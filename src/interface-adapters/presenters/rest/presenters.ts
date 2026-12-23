import type { PageResult } from "../../../application/dto/pagination";
import type { CursorCodec } from "../../shared/cursor-codec";
import { presentCursorPage } from "../shared/entities";

export {
  presentDelivery,
  presentDestination,
  presentGroup,
  presentMessage,
} from "../shared/entities";

/** REST page envelope over the shared cursor-page shape. */
export function presentPage<T, Id extends string, Out>(
  page: PageResult<T, Id>,
  codec: CursorCodec<Id>,
  present: (item: T) => Out,
): {
  readonly data: readonly Out[];
  readonly page: { readonly next_cursor: string | null; readonly has_more: boolean };
} {
  const flat = presentCursorPage(page, codec, present);
  return {
    data: flat.items,
    page: { next_cursor: flat.next_cursor, has_more: flat.has_more },
  };
}
