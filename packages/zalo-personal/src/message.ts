import { type Message, ThreadType } from "zca-js";
import type { Connection, InboundMessage } from "../../core/src/types";

export function normalize(
  connection: Connection,
  ownId: string,
  m: Message,
): InboundMessage | null {
  if (m?.isSelf !== false || !m.data || (m.type !== ThreadType.User && m.type !== ThreadType.Group))
    return null;
  const { uidFrom: authorId, msgId, content, quote, dName } = m.data;
  if (
    typeof authorId !== "string" ||
    !authorId ||
    authorId === "0" ||
    authorId === ownId ||
    typeof msgId !== "string" ||
    !msgId
  )
    return null;
  const group = m.type === ThreadType.Group;
  const id = group ? m.threadId : authorId;
  if (typeof id !== "string" || !id || id === "0" || typeof content !== "string" || !content.trim())
    return null;
  return {
    provider: connection.provider,
    connectionId: connection.connectionId,
    chat: { kind: group ? "group" : "dm", id },
    platformMessageId: msgId,
    authorId,
    text: content,
    selfAuthored: false,
    ...(typeof dName === "string" && dName ? { authorName: dName } : {}),
    ...(typeof quote?.msg === "string" ? { quote: quote.msg } : {}),
    mentioned:
      group && Array.isArray(m.data.mentions) && m.data.mentions.some((x) => x?.uid === ownId),
    replyToBot: quote?.ownerId === ownId,
  };
}
