import type { Delivery } from "../../../domain/entities/delivery";
import type { Destination } from "../../../domain/entities/destination";
import type { Group } from "../../../domain/entities/group";
import type { Message } from "../../../domain/entities/message";
import type { WebText } from "./i18n/text";

/** Keep this slot outside the table so htmx can replace pagination out-of-band. */
export function LoadMoreSlot(props: {
  readonly text: WebText;
  readonly nextHref: string | null;
  readonly target: string;
  readonly oob?: boolean;
}) {
  return (
    <div
      id="load-more-slot"
      class="list-footer"
      {...(props.oob === true ? { "hx-swap-oob": "true" } : {})}
    >
      {props.nextHref !== null ? (
        <button
          type="button"
          class="secondary-button"
          hx-get={props.nextHref}
          hx-target={props.target}
          hx-swap="beforeend"
        >
          {props.text.t("list.loadMore")}
        </button>
      ) : null}
    </div>
  );
}

export function DestinationRow(props: {
  readonly destination: Destination;
  readonly text: WebText;
}) {
  const { destination, text } = props;
  const disabled = destination.disabledAtMs !== null;
  return (
    <tr id={`destination-${destination.id}`}>
      <td data-label={text.field("id")}>
        <a href={`/destinations/${destination.id}`} class="id-link">
          {destination.id}
        </a>
      </td>
      <td data-label={text.field("name")}>{destination.name}</td>
      <td data-label={text.field("transport")}>{text.transportKind(destination.transportKind)}</td>
      <td data-label={text.field("state")}>
        <span class={`status-badge ${disabled ? "status-disabled" : "status-delivered"}`}>
          {disabled
            ? text.t("destination.disabledAt", text.dateTime(destination.disabledAtMs))
            : text.destinationState("active")}
        </span>
      </td>
      <td data-label={text.field("created")}>{text.dateTime(destination.createdAtMs)}</td>
      <td data-label={text.field("actions")}>
        {!disabled && (
          <button
            type="button"
            class="danger-button"
            hx-delete={`/destinations/${destination.id}`}
            hx-target={`#destination-${destination.id}`}
            hx-swap="outerHTML"
            hx-confirm={text.t("destination.confirm")}
          >
            {text.t("destination.delete")}
          </button>
        )}
      </td>
    </tr>
  );
}

export function GroupRow(props: { readonly group: Group; readonly text: WebText }) {
  const { group, text } = props;
  return (
    <tr id={`group-${group.id}`}>
      <td data-label={text.field("id")}>
        <a href={`/groups/${group.id}`} class="id-link">
          {group.id}
        </a>
      </td>
      <td data-label={text.field("name")}>{group.name}</td>
      <td data-label={text.field("description")}>{group.description ?? "—"}</td>
      <td data-label={text.field("created")}>{text.dateTime(group.createdAtMs)}</td>
    </tr>
  );
}

export function MessageRow(props: { readonly message: Message; readonly text: WebText }) {
  const { message, text } = props;
  return (
    <tr>
      <td data-label={text.field("id")}>
        <a href={`/messages/${message.id}`} class="id-link">
          {message.id}
        </a>
      </td>
      <td data-label={text.field("target")}>
        {message.target.type === "destination"
          ? text.t("message.destination", message.target.destinationId)
          : text.t("message.group", message.target.groupId)}
      </td>
      <td data-label={text.field("created")}>{text.dateTime(message.createdAtMs)}</td>
    </tr>
  );
}

export function DeliveryStatus(props: {
  readonly status: Delivery["status"];
  readonly text: WebText;
}) {
  return (
    <span class={`status-badge status-${props.status}`} data-status={props.status}>
      {props.text.deliveryStatus(props.status)}
    </span>
  );
}

export function DeliveryRow(props: { readonly delivery: Delivery; readonly text: WebText }) {
  const { delivery, text } = props;
  return (
    <tr>
      <td data-label={text.field("id")}>
        <a href={`/deliveries/${delivery.id}`} class="id-link">
          {delivery.id}
        </a>
      </td>
      <td data-label={text.field("status")}>
        <DeliveryStatus status={delivery.status} text={text} />
      </td>
      <td data-label={text.field("attempts")}>{text.number(delivery.attempts)}</td>
      <td data-label={text.field("lastError")}>
        <span class="error-code">{delivery.lastErrorCode ?? "—"}</span>
      </td>
      <td data-label={text.field("created")}>{text.dateTime(delivery.createdAtMs)}</td>
      <td data-label={text.field("delivered")}>{text.dateTime(delivery.deliveredAtMs)}</td>
    </tr>
  );
}

export function Table(props: {
  readonly headers: readonly string[];
  readonly bodyId: string;
  readonly emptyMessage: string;
  readonly rows: readonly unknown[];
}) {
  return (
    <div class="table-wrap">
      <table class="record-table">
        <thead>
          <tr>
            {props.headers.map((header) => (
              <th scope="col">{header}</th>
            ))}
          </tr>
        </thead>
        <tbody id={props.bodyId}>
          {props.rows.length > 0 ? (
            props.rows
          ) : (
            <tr class="empty-row">
              <td colspan={props.headers.length}>{props.emptyMessage}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
