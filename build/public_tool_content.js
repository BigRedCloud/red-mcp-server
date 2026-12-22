// Only server-owned formatters can mark content for the public boundary.
export const formattedPublicContent = Symbol("formattedPublicContent");
export function publicTextBlock(text) {
    return { type: "text", text, [formattedPublicContent]: true };
}
export function publicTextResponse(text) {
    return { content: [publicTextBlock(text)] };
}
