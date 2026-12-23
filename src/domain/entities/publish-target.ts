import type { DestinationId } from "./destination";
import type { GroupId } from "./group";

export type PublishTarget =
  | {
      readonly type: "destination";
      readonly destinationId: DestinationId;
    }
  | {
      readonly type: "group";
      readonly groupId: GroupId;
    };
