// Prepare only server-validated raster files. Limit the socket payload and
// strip camera metadata without fetching a storage URL from the browser.
export async function prepareGeminiImage(file: File) {
  const image = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1280 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image conversion unavailable');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
    if (!data) throw new Error('Image conversion failed');
    return { mimeType: 'image/jpeg', data };
  } finally {
    image.close();
  }
}
