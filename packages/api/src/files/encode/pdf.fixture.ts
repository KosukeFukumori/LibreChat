/** Builds a minimal valid PDF with `pages` real pages so the production parser counts them. */
export function createValidPdf(pages: number): Buffer {
  const objects = ['', '<< /Type /Catalog /Pages 2 0 R >>', ''];
  const kids: string[] = [];
  for (let page = 1; page <= pages; page++) {
    const index = objects.length;
    kids.push(`${index} 0 R`);
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>');
  }
  objects[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`;
  let pdf = '%PDF-1.7\n';
  const offsets = [0];
  for (let i = 1; i < objects.length; i++) {
    offsets.push(pdf.length);
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const startXref = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  pdf += offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('');
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${startXref}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

export interface PdfPageFixture {
  /** ASCII without parentheses; a line break starts a new line. */
  text?: string;
  /** A JPEG drawn over the whole page, as a scanner writes it. */
  scan?: { jpeg: Buffer; width: number; height: number };
}

/** Builds a PDF whose pages carry text, a scan, or nothing. */
export function createPdf(pages: PdfPageFixture[]): Buffer {
  const objects: Buffer[] = [];
  const add = (body: string, stream?: Buffer): number => {
    objects.push(
      stream
        ? Buffer.concat([Buffer.from(`${body}\nstream\n`), stream, Buffer.from('\nendstream')])
        : Buffer.from(body),
    );
    return objects.length;
  };
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids = pages.map(({ text, scan }) => {
    const image =
      scan &&
      add(
        `<< /Type /XObject /Subtype /Image /Width ${scan.width} /Height ${scan.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${scan.jpeg.length} >>`,
        scan.jpeg,
      );
    const content = Buffer.from(
      [
        image ? 'q 612 0 0 792 0 0 cm /Im0 Do Q' : '',
        text
          ? `BT /F1 12 Tf 14 TL 72 720 Td ${text
              .split('\n')
              .map((line) => `(${line}) Tj T*`)
              .join(' ')} ET`
          : '',
      ].join('\n'),
    );
    const contents = add(`<< /Length ${content.length} >>`, content);
    const xobject = image ? `/XObject << /Im0 ${image} 0 R >>` : '';
    return add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> ${xobject} >> /Contents ${contents} 0 R >>`,
    );
  });
  objects[1] = Buffer.from(
    `<< /Type /Pages /Kids [${kids.map((kid) => `${kid} 0 R`).join(' ')}] /Count ${pages.length} >>`,
  );

  const chunks: Buffer[] = [Buffer.from('%PDF-1.7\n')];
  let size = chunks[0].length;
  const push = (chunk: Buffer) => {
    chunks.push(chunk);
    size += chunk.length;
  };
  const offsets = objects.map((body, index) => {
    const offset = size;
    push(Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]));
    return offset;
  });
  const start = size;
  push(
    Buffer.from(
      [
        `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`,
        ...offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`),
        `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`,
      ].join(''),
    ),
  );
  return Buffer.concat(chunks);
}
