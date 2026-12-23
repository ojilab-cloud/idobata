// Generate fixtures first: UI_SNAPSHOT_DIR=.ui-check pnpm test:unit
// Then run: pnpm build:css && node scripts/verify-web-ui.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const directory = resolve(".ui-check");
const fixtures = (await readdir(directory)).filter((name) => name.endsWith(".html"));
assert(fixtures.length > 0, "Generate the HTML fixtures first.");
const css = await readFile("public/static/app.css", "utf8");
const chrome = spawn(process.env.CHROME ?? "/usr/bin/google-chrome", [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--no-proxy-server", "--remote-debugging-port=0",
  `--user-data-dir=${directory}/chrome-profile`, "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
let socket;
try {
  const endpoint = await new Promise((accept, reject) => {
    let log = "";
    chrome.stderr.on("data", (data) => {
      log += data;
      const match = log.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) accept(match[1]);
    });
    chrome.once("error", reject);
    chrome.once("exit", (code) => reject(new Error(`Chrome exited: ${code}`)));
  });
  const targets = await (await fetch(`${endpoint.replace("ws:", "http:").split("/devtools/")[0]}/json/list`)).json();
  socket = new WebSocket(targets[0].webSocketDebuggerUrl);
  await once(socket, "open");
  let id = 0;
  const pending = new Map();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.accept(message.result);
    }
  });
  const call = (method, params = {}) => new Promise((accept, reject) => {
    pending.set(++id, { accept, reject, timer: setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), 10000) });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    assert(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  await call("Page.enable");
  const results = [];
  for (const width of [1440, 390, 320]) {
    await call("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: width < 800 });
    // A light OS must not switch the initial rendering away from dark.
    await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    for (const fixture of fixtures) {
      const nativeConsent = fixture.endsWith("-consent.html");
      console.log(`Checking ${fixture} at ${width}px`);
      const html = (await readFile(`${directory}/${fixture}`, "utf8"))
        .replace(/<link rel="stylesheet"[^>]*>/, `<style>${css}</style>`)
        .replace(/<script[^>]*><\/script>/, "");
      const { frameTree } = await call("Page.getFrameTree");
      await call("Page.setDocumentContent", { frameId: frameTree.frame.id, html });
      await call("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      await call("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      const metrics = await evaluate(`(() => {
        const root = getComputedStyle(document.documentElement);
        const text = document.body.innerText;
        const control = document.querySelector('input:not([type=hidden]),select');
        const rgb = value => value.match(/[\\d.]+/g).slice(0, 3).map(Number);
        const luminance = color => rgb(color).map(value => {
          const channel = value / 255;
          return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
        }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
        let minimumContrast = 100;
        const lowContrast = [];
        for (const element of document.querySelectorAll('body *')) {
          if (!element.getClientRects().length || element.closest(':disabled') ||
              ![...element.childNodes].some(node => node.nodeType === 3 && node.textContent.trim())) continue;
          const foreground = getComputedStyle(element).color;
          let background = getComputedStyle(element).backgroundColor;
          let parent = element.parentElement;
          while (background === 'rgba(0, 0, 0, 0)' && parent) {
            background = getComputedStyle(parent).backgroundColor;
            parent = parent.parentElement;
          }
          const first = luminance(foreground), second = luminance(background);
          const contrast = (Math.max(first, second) + .05) / (Math.min(first, second) + .05);
          minimumContrast = Math.min(minimumContrast, contrast);
          if (contrast < 4.5) lowContrast.push({ text: element.textContent.slice(0, 50), contrast });
        }
        const result = {
          minimumContrast, lowContrast,
          width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
          scheme: root.colorScheme, background: root.backgroundColor,
          headings: document.querySelectorAll('h1').length,
          lightOS: matchMedia('(prefers-color-scheme: light)').matches,
          controlBackground: control ? getComputedStyle(control).backgroundColor : null,
          ornaments: /OPERATOR CONSOLE|Workspace|End of list/.test(text),
        };
        result.focusOutline = getComputedStyle(document.activeElement).outlineStyle;
        document.activeElement.blur();
        return result;
      })()`);
      assert.deepEqual(metrics.lowContrast, [], `${fixture} has low-contrast text`);
      if (!nativeConsent) {
        assert.equal(metrics.scheme, "dark");
        assert.equal(metrics.background, "rgb(21, 23, 28)");
      }
      assert.equal(metrics.lightOS, true);
      assert.equal(metrics.headings, 1);
      assert.equal(metrics.ornaments, false);
      assert(metrics.scrollWidth <= width, `${fixture} overflows at ${width}: ${metrics.scrollWidth}`);
      if (!nativeConsent && metrics.controlBackground) assert.equal(metrics.controlBackground, "rgb(21, 23, 28)");
      if (!nativeConsent) assert.equal(metrics.focusOutline, "solid");
      else assert.notEqual(metrics.focusOutline, "none");
      const language = await evaluate(`(() => {
        const locale = document.documentElement.lang;
        const form = document.querySelector('.locale-switch');
        return {
          locale,
          darkMeta: document.querySelector('meta[name="color-scheme"]')?.content,
          switchValues: form ? [...form.querySelectorAll('button')].map(button => [button.value, button.lang]) : null,
          current: form?.querySelector('[aria-current="true"]')?.value,
          fullPost: form ? form.method === 'post' && form.getAttribute('action') === '/locale' && !form.hasAttribute('hx-post') : null,
          statuses: [...document.querySelectorAll('[data-status]')].every(badge => badge.classList.contains('status-' + badge.dataset.status) && (locale !== 'ja' || badge.textContent !== badge.dataset.status)),
        };
      })()`);
      assert(["ja", "en"].includes(language.locale));
      assert.equal(language.darkMeta, "dark");
      assert.equal(language.statuses, true);
      if (!nativeConsent) {
        assert.deepEqual(language.switchValues, [["ja", "ja"], ["en", "en"]]);
        assert.equal(language.current, language.locale);
        assert.equal(language.fullPost, true);
      } else {
        assert.equal(language.switchValues, null);
      }
      const screenshot = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      const filename = `${fixture.slice(0, -5)}-${width}-light-os.png`;
      await writeFile(`${directory}/${filename}`, Buffer.from(screenshot.data, "base64"));
      results.push({ fixture, ...metrics, ...language, screenshot: filename });
    }
  }
  await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  assert.equal(await evaluate("getComputedStyle(document.documentElement).colorScheme"), "dark");
  assert.equal(await evaluate("document.querySelector('meta[name=\"color-scheme\"]').content"), "dark");
  await writeFile(`${directory}/browser-results.json`, JSON.stringify(results, null, 2));
  console.log(`Verified ${results.length} page/viewport combinations with light OS preference; dark OS also retains dark mode. Screenshots: ${directory}`);
} finally {
  socket?.close();
  chrome.kill();
}
