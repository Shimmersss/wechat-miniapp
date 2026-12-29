function ascii(text) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 127) throw new Error('PDF 内容编码无效');
    bytes[i] = code;
  }
  return bytes;
}

/** 每页一张 JPEG，尺寸用毫米；可在位图上叠加对齐打印点的矢量条码。 */
function imagePdf(items) {
  if (!items.length) throw new Error('没有可打印的页面');
  const pt = mm => (mm * 72 / 25.4).toFixed(3);
  const objects = [
    ascii('<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /PrintScaling /None >> >>'),
    ascii(`<< /Type /Pages /Kids [${items.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] /Count ${items.length} >>`)
  ];
  items.forEach(({ jpeg, width, height, pixels, overlay = '' }, i) => {
    if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('打印图像导出失败');
    const content = `q ${pt(width)} 0 0 ${pt(height)} 0 0 cm /L Do Q\n${overlay}`;
    const id = 3 + i * 3;
    objects.push(ascii(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pt(width)} ${pt(height)}] /Resources << /XObject << /L ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`));
    objects.push(ascii(`<< /Length ${content.length} >>\nstream\n${content}endstream`));
    objects.push([
      ascii(`<< /Type /XObject /Subtype /Image /Width ${pixels.width} /Height ${pixels.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`),
      jpeg,
      ascii('\nendstream')
    ]);
  });
  const parts = [ascii('%PDF-1.4\n'), new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])];
  let size = parts[0].length + parts[1].length;
  const push = part => { parts.push(part); size += part.length; };
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(size);
    push(ascii(`${index + 1} 0 obj\n`));
    (Array.isArray(body) ? body : [body]).forEach(push);
    push(ascii('\nendobj\n'));
  });
  const startxref = size;
  let tail = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) tail += `${String(offset).padStart(10, '0')} 00000 n \n`;
  push(ascii(tail + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`));
  const pdf = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { pdf.set(part, at); at += part.length; }
  return pdf;
}

module.exports = { imagePdf };
