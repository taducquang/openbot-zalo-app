import { imageSize } from "image-size";
import type { AttachmentSource } from "zca-js";
import type { DriverContext, Media } from "../../core/src/types";

export async function upload(
  ctx: DriverContext,
  media: Media,
): Promise<Exclude<AttachmentSource, string>> {
  if (!ctx.loadUpload) throw Error("Media staging unavailable");
  const data = await ctx.loadUpload(media.url);
  if (!data.length || data.length > 8 * 1024 * 1024) throw Error("Invalid media size");
  if (media.kind === "image") {
    const { width, height, type } = imageSize(data);
    if (
      !width ||
      !height ||
      width * height > 64_000_000 ||
      !["jpg", "png", "webp"].includes(type ?? "")
    )
      throw Error("Unsupported image");
    return { data, filename: `image.${type}`, metadata: { totalSize: data.length, width, height } };
  }
  // Never pass a URL, raw remote filename or a disk path to the SDK.
  const ext = /\.(pdf|csv|txt|docx?|xlsx?)$/i.exec(new URL(media.url).pathname)?.[1]?.toLowerCase();
  if (!ext) throw Error("Unsupported document extension");
  return { data, filename: `document.${ext}`, metadata: { totalSize: data.length } };
}
