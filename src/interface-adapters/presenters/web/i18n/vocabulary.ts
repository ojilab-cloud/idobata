import type { Delivery } from "../../../../domain/entities/delivery";
import type { TransportKind } from "../../../../transports/registry";

type Term = { readonly en: string; readonly ja: string; readonly jaAvoid?: readonly string[] };
type Noun = Term & { readonly enPlural: string };

export const ENTITY = {
  destination: {
    en: "Destination",
    enPlural: "Destinations",
    ja: "配信先",
    jaAvoid: ["宛先", "送信先"],
  },
  group: { en: "Group", enPlural: "Groups", ja: "グループ" },
  message: { en: "Message", enPlural: "Messages", ja: "メッセージ" },
  delivery: { en: "Delivery", enPlural: "Deliveries", ja: "配信", jaAvoid: ["送信", "デリバリー"] },
  member: { en: "Member", enPlural: "Members", ja: "メンバー" },
} as const satisfies Record<string, Noun>;

export const FIELD = {
  id: { en: "ID", ja: "ID" },
  name: { en: "Name", ja: "名前" },
  description: { en: "Description", ja: "説明" },
  transport: { en: "Transport", ja: "トランスポート" },
  state: { en: "State", ja: "状態" },
  status: { en: "Status", ja: "ステータス" },
  target: { en: "Target", ja: "対象" },
  attempts: { en: "Attempts", ja: "試行回数" },
  lastError: { en: "Last error", ja: "最後のエラー" },
  created: { en: "Created", ja: "作成日時" },
  updated: { en: "Updated", ja: "更新日時" },
  delivered: { en: "Delivered", ja: "配信完了日時" },
  idempotencyKey: { en: "Idempotency key", ja: "冪等キー" },
  webhookUrl: { en: "Webhook URL", ja: "Webhook URL" },
  actions: { en: "Actions", ja: "操作" },
  requestId: { en: "Request ID", ja: "リクエスト ID" },
  content: { en: "Content", ja: "内容" },
} as const satisfies Record<string, Term>;

export const DELIVERY_STATUS = {
  pending: { en: "pending", ja: "保留中" },
  queued: { en: "queued", ja: "キュー投入済み" },
  delivering: { en: "delivering", ja: "配信中" },
  retrying: { en: "retrying", ja: "再試行待ち" },
  delivered: { en: "delivered", ja: "配信済み" },
  failed: { en: "failed", ja: "失敗" },
} as const satisfies Record<Delivery["status"], Term>;
export const DESTINATION_STATE = {
  active: { en: "active", ja: "有効" },
  disabled: { en: "disabled", ja: "無効" },
} as const satisfies Record<"active" | "disabled", Term>;
export const TRANSPORT_KIND = {
  webhook: { en: "webhook", ja: "Webhook" },
} as const satisfies Record<TransportKind, Term>;
