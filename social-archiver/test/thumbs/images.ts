import sharp from 'sharp';

/** A real JPEG of the given size; `orientation` sets the EXIF tag. */
export async function jpeg(width: number, height: number, orientation?: number): Promise<Uint8Array> {
  const image = sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } },
  }).jpeg();
  return new Uint8Array(await (orientation ? image.withMetadata({ orientation }) : image).toBuffer());
}

export const GARBAGE = new Uint8Array([0xff, 0xd8, 0x00, 1, 2, 3, 4, 5]);

export async function dimensions(path: string): Promise<{ width: number; height: number; format: string }> {
  const m = await sharp(path).metadata();
  return { width: m.width ?? 0, height: m.height ?? 0, format: m.format ?? '' };
}
