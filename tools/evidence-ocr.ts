import { spawnSync } from 'node:child_process';
import path from 'node:path';

// Only the verified image bytes cross stdin. Never pass a filename, attachment metadata,
// user text, the inherited environment or a dynamically constructed command to PowerShell.
const windowsOcr = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation?1' } |
    Select-Object -First 1
function Wait-ImageOperation($operation, [Type]$type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    return $task.GetAwaiter().GetResult()
}
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) { exit 2 }
$stream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
$output = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForWrite($stream)
[Console]::OpenStandardInput().CopyTo($output)
$output.Flush()
$stream.Seek(0)
$decoder = Wait-ImageOperation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$limit = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
if ($decoder.FrameCount -ne 1 -or $decoder.PixelWidth -gt $limit -or $decoder.PixelHeight -gt $limit -or
    [long]$decoder.PixelWidth * $decoder.PixelHeight -gt 12000000) { exit 3 }
$bitmap = Wait-ImageOperation ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)) ([Windows.Graphics.Imaging.SoftwareBitmap])
$result = Wait-ImageOperation ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
[Console]::Write($result.Text)
`;

export type ImageText = { text: string } | { text: null; reason: string };

/** Local best effort only. Recognition never attests visual interpretation or replaces required evidence. */
export function recognizeImageText(bytes: Buffer): ImageText {
    const system = process.env.SystemRoot;
    if (process.platform !== 'win32' || !system || !path.isAbsolute(system))
        return { text: null, reason: 'OCR local indisponível neste sistema.' };
    const exe = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', windowsOcr], {
        input: bytes,
        encoding: 'utf8',
        env: { SystemRoot: system, WINDIR: system },
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 64 * 1024,
    });
    if (result.status === 3) return { text: null, reason: 'Imagem fora dos limites do OCR local.' };
    if (result.error && 'code' in result.error && result.error.code === 'ETIMEDOUT')
        return { text: null, reason: 'Tempo do OCR local esgotado.' };
    if (result.error || result.status !== 0)
        return { text: null, reason: 'OCR local indisponível ou leitura incompleta.' };
    const text = result.stdout.trim();
    if (!text) return { text: null, reason: 'OCR local sem texto legível.' };
    if (text.length > 2000) return { text: null, reason: 'OCR local excedeu o limite de texto. Solicite um recorte.' };
    return { text };
}
