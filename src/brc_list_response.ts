export const listPaginationFields = "count totalCount page pageSize pageCount hasMore totalPages";
export const listRowFields = ["items", "result", "value"];
export const listNextLinkFields = ["nextpagelink", "@odata.nextlink"];

const paginationKeys = new Set(listPaginationFields.toLowerCase().split(" "));
const knownContentTypes = new Set([
  "application/json", "application/problem+json", "application/octet-stream",
  "text/html", "text/plain", "text/json", "application/xml", "text/xml",
]);

export class UnexpectedBrcListResponse extends Error {}

export function requireBrcListResponse(
  body: unknown,
  bodyFormat: "empty" | "json" | "non_json",
  response: Response,
  method: string,
  path: string,
  authPresent: boolean,
): void {
  if (Array.isArray(body)) return;
  const entries = body !== null && typeof body === "object"
    ? Object.entries(body).map(([key, value]) => [key.toLowerCase(), value] as const)
    : undefined;
  if (entries?.some(([key, value]) =>
    (listRowFields.includes(key) && Array.isArray(value)) ||
    (paginationKeys.has(key) && (value === null || ["string", "number", "boolean"].includes(typeof value))) ||
    (listNextLinkFields.includes(key) && typeof value === "string" && value.length > 0),
  )) return;

  const responseShape = bodyFormat === "empty" ? "empty_body"
    : bodyFormat === "non_json" ? "non_json"
    : entries?.length === 0 ? "empty_object"
    : entries?.some(([key, value]) => key === "data" && Array.isArray(value)) ? "json_object_data"
    : entries ? "unknown_object" : "json_scalar";
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  console.warn(`red.brc.unexpected_list_response ${JSON.stringify({
    method,
    path: path.split("?", 1)[0],
    authPresent,
    status: response.status,
    contentType: mediaType ? (knownContentTypes.has(mediaType) ? mediaType : "other") : "missing",
    responseShape,
  })}`);
  throw new UnexpectedBrcListResponse();
}
