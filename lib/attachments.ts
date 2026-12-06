export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;

export const ATTACHMENT_EXTENSIONS = [".pdf", ".doc", ".docx", ".rtf", ".txt"];

export function getAttachmentMimeType(fileName: string) {
  const extension = fileName.toLowerCase().slice(fileName.lastIndexOf("."));
  switch (extension) {
    case ".pdf":
      return "application/pdf";
    case ".doc":
      return "application/msword";
    case ".docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case ".rtf":
      return "application/rtf";
    case ".txt":
      return "text/plain";
    default:
      return null;
  }
}
