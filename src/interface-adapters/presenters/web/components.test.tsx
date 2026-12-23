import { describe, expect, it } from "vitest";
import { DELIVERY_STATUSES, type Delivery } from "../../../domain/entities/delivery";
import { randomDeliveryId, randomDestinationId, randomMessageId } from "../../../testing/builders";
import { DeliveryRow, DeliveryStatus, LoadMoreSlot, Table } from "./components";
import { webText } from "./i18n/text";

const text = webText("en");

describe("Console presentation", () => {
  it.each(DELIVERY_STATUSES)("names %s without relying on color or an icon", (status) => {
    const html = <DeliveryStatus text={text} status={status} />;
    expect(html.toString()).toContain(`>${status}</span>`);
    expect(html.toString()).not.toContain('aria-hidden="true"');
  });

  it.each(DELIVERY_STATUSES)("localizes %s without changing its machine identity", (status) => {
    const ja = webText("ja");
    const html = (<DeliveryStatus text={ja} status={status} />).toString();
    expect(html).toContain(`>${ja.deliveryStatus(status)}</span>`);
    expect(html).toContain(`class="status-badge status-${status}"`);
    expect(html).toContain(`data-status="${status}"`);
    expect(html).not.toContain(`>${status}</span>`);
  });

  it("preserves full delivery IDs and labels in list fragments", () => {
    const delivery: Delivery = {
      id: randomDeliveryId(),
      messageId: randomMessageId(),
      destinationId: randomDestinationId(),
      status: "retrying",
      attempts: 3,
      lastErrorCode: "http_503",
      createdAtMs: 1788235200000,
      updatedAtMs: 1788235200000,
      deliveredAtMs: null,
    };
    const html = (<DeliveryRow text={text} delivery={delivery} />).toString();
    expect(html).toContain(`href="/deliveries/${delivery.id}"`);
    expect(html).toContain(`>${delivery.id}</a>`);
    for (const label of ["ID", "Status", "Attempts", "Last error", "Created", "Delivered"]) {
      expect(html).toContain(`data-label="${label}"`);
    }
    expect(html).toContain("http_503");
  });

  it("explains an empty list without an ornamental pagination footer", () => {
    const html = (
      <Table
        headers={["ID", "Name"]}
        bodyId="rows"
        emptyMessage="Register a destination above."
        rows={[]}
      />
    ).toString();
    expect(html).toContain('colspan="2"');
    expect(html).toContain("Register a destination above.");
    const footer = (<LoadMoreSlot text={text} nextHref={null} target="#rows" oob />).toString();
    expect(footer).toContain('hx-swap-oob="true"');
    expect(footer).not.toContain("End of list");
    expect(footer).not.toContain("<button");
  });

  it("localizes pagination without changing its out-of-band replacement contract", () => {
    const html = (
      <LoadMoreSlot
        text={webText("ja")}
        nextHref="/deliveries?cursor=next"
        target="#delivery-rows"
        oob
      />
    ).toString();
    expect(html).toContain("さらに表示");
    expect(html).not.toContain("Load more");
    expect(html).toContain('hx-swap-oob="true"');
    expect(html).toContain('hx-get="/deliveries?cursor=next"');
    expect(html).toContain('hx-target="#delivery-rows"');
    expect(html).toContain('hx-swap="beforeend"');
  });

  it("keeps cursor pagination and its out-of-band replacement contract", () => {
    const html = (
      <LoadMoreSlot text={text} nextHref="/deliveries?cursor=next" target="#delivery-rows" oob />
    ).toString();
    expect(html).toContain('id="load-more-slot"');
    expect(html).toContain('hx-swap-oob="true"');
    expect(html).toContain('hx-get="/deliveries?cursor=next"');
    expect(html).toContain('hx-target="#delivery-rows"');
    expect(html).toContain('hx-swap="beforeend"');
  });
});
