import { extname } from 'node:path'

/** 「看效果」的文件、群里的成果和附件，点了只会打开看的类型。其余的（压缩包、日志、代码、脚本、应用和安装包等）只在访达里指出来，免得一打开就运行。 */
export function openable(path: string) {
  return /^\.(?:pdf|txt|md|rtf|docx?|xlsx?|pptx?|csv|pages|numbers|key|png|jpe?g|gif|webp|heic|bmp|tiff?|svg|mp3|wav|m4a|aac|flac|ogg|mp4|mov|m4v|webm|avi|mkv|html?)$/iu.test(extname(path))
}
