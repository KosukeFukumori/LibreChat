/** 画像の寸法を測る。ブラウザーが読めない画像では失敗する。 */
export function measureImage(file: File): Promise<{ width: number; height: number }> {
  const url = URL.createObjectURL(file);
  return new Promise<{ width: number; height: number }>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => reject(new Error('Could not read the image'));
    image.src = url;
  }).finally(() => URL.revokeObjectURL(url));
}
