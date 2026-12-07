/**
 * Turn a picked photo into a small centered square JPEG (default 512px) so a
 * 12-megapixel phone photo uploads as ~60 KB. Honors EXIF rotation (via
 * createImageBitmap's imageOrientation) so phone photos aren't sideways.
 */
export async function squarePhoto(file: File, size = 512): Promise<Blob> {
  if (!file.type.startsWith("image/")) throw new Error("Please choose a photo (JPG or PNG).");
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error("That photo couldn't be opened. Try a JPG or PNG.");
  }
  const side = Math.min(bitmap.width, bitmap.height);
  const sx = (bitmap.width - side) / 2;
  const sy = (bitmap.height - side) / 2;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("That photo couldn't be opened.");
  ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, size, size);
  bitmap.close();
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.85));
  if (!blob) throw new Error("That photo couldn't be opened.");
  return blob;
}
