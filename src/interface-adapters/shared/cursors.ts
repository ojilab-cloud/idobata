import { asDeliveryID } from "../../domain/entities/delivery";
import { asDestinationID } from "../../domain/entities/destination";
import { asGroupID } from "../../domain/entities/group";
import { asMessageID } from "../../domain/entities/message";
import { createCursorCodec } from "./cursor-codec";

/** Per-resource cursor codecs shared by REST / Web / MCP surfaces. */
export const destinationCursorCodec = createCursorCodec(asDestinationID);
export const groupCursorCodec = createCursorCodec(asGroupID);
export const messageCursorCodec = createCursorCodec(asMessageID);
export const deliveryCursorCodec = createCursorCodec(asDeliveryID);
