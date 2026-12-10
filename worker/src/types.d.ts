declare module "ffprobe-static" {
  const value: { path: string };
  export default value;
}

declare module "pdf-parse/lib/pdf-parse.js" {
  interface PdfParseOptions {
    pagerender?: (pageData: {
      getTextContent: () => Promise<{ items: Array<{ str?: string }> }>;
    }) => Promise<string>;
    max?: number;
  }
  interface PdfParseResult {
    numpages: number;
    text: string;
  }
  function pdfParse(dataBuffer: Buffer, options?: PdfParseOptions): Promise<PdfParseResult>;
  export default pdfParse;
}

declare module "officeparser" {
  const officeParser: {
    parseOfficeAsync(file: string | Buffer): Promise<string>;
  };
  export default officeParser;
}
