// Only server-owned formatters can mark content for the public boundary.
export const formattedPublicContent = Symbol("formattedPublicContent");

export function publicTextBlock(text: string) {
  return { type: "text" as const, text, [formattedPublicContent]: true as const };
}

export function publicTextResponse(text: string) {
  return { content: [publicTextBlock(text)] };
}
