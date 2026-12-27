using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using Windows.Foundation;
using Windows.Graphics.Imaging;
using Windows.Media.FaceAnalysis;
using Windows.Media.Ocr;
using Windows.Storage;

class CaptionOcr {
    static int Main(string[] args) {
        Console.OutputEncoding = new UTF8Encoding(false);
        try {
            if (args.Length == 3 && args[0] == "--faces") ReadFaces(args[1], args[2]);
            else Read(args[0]);
            return 0;
        }
        catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
    }
    static T Finish<T>(IAsyncOperation<T> operation) {
        while (operation.Status == AsyncStatus.Started) Thread.Sleep(10);
        try { return operation.GetResults(); } finally { operation.Close(); }
    }
    static void Read(string folder) {
        var language = OcrEngine.AvailableRecognizerLanguages.FirstOrDefault(l => l.LanguageTag.StartsWith("zh"));
        var engine = language == null ? OcrEngine.TryCreateFromUserProfileLanguages() : OcrEngine.TryCreateFromLanguage(language);
        if (engine == null) throw new InvalidOperationException("No installed OCR language");
        Console.WriteLine(engine.RecognizerLanguage.LanguageTag);
        foreach (var name in Directory.GetFiles(folder, "*.png").OrderBy(s => s)) {
            var file = Finish(StorageFile.GetFileFromPathAsync(name));
            using (var stream = Finish(file.OpenAsync(FileAccessMode.Read))) {
                var decoder = Finish(BitmapDecoder.CreateAsync(stream));
                using (var bitmap = Finish(decoder.GetSoftwareBitmapAsync())) {
                    var result = Finish(engine.RecognizeAsync(bitmap));
                    foreach (var line in result.Lines)
                        Console.WriteLine(Path.GetFileName(name) + "\t" + line.Text);
                }
            }
        }
    }
    // Each row is a shot number, PTS and a frame decoded by the host.
    // Frame-local rectangles carry no identity across frames or edits.
    static void ReadFaces(string manifest, string output) {
        if (!FaceDetector.IsSupported) throw new InvalidOperationException("Windows face detection unavailable");
        var detector = Finish(FaceDetector.CreateAsync());
        var format = BitmapPixelFormat.Gray8;
        if (!FaceDetector.IsBitmapPixelFormatSupported(format)) throw new InvalidOperationException("Gray8 face detection unavailable");
        foreach (var shot in File.ReadAllLines(manifest).Select(s => s.Split('\t')).GroupBy(s => s[0])) {
            int col = 0, tileW = 240, tileH = 300;
            using (var sheet = new Bitmap(tileW * shot.Count(), tileH + 20))
            using (var graphics = Graphics.FromImage(sheet))
            using (var pen = new Pen(Color.SpringGreen, 2)) {
                graphics.Clear(Color.FromArgb(24, 26, 30));
                foreach (var row in shot) {
                    var file = Finish(StorageFile.GetFileFromPathAsync(row[2]));
                    using (var stream = Finish(file.OpenAsync(FileAccessMode.Read))) {
                        var decoder = Finish(BitmapDecoder.CreateAsync(stream));
                        using (var decoded = Finish(decoder.GetSoftwareBitmapAsync()))
                        using (var bitmap = SoftwareBitmap.Convert(decoded, format))
                        using (var source = System.Drawing.Image.FromFile(row[2])) {
                            var faces = Finish(detector.DetectFacesAsync(bitmap));
                            int w = bitmap.PixelWidth, h = bitmap.PixelHeight;
                            float scale = Math.Min((float)tileW / w, (float)tileH / h);
                            float x = col * tileW + (tileW - w * scale) / 2, y = (tileH - h * scale) / 2;
                            graphics.DrawImage(source, x, y, w * scale, h * scale);
                            var boxes = new List<string>();
                            foreach (var face in faces) {
                                var b = face.FaceBox;
                                boxes.Add(string.Join(",", b.X, b.Y, b.Width, b.Height));
                                graphics.DrawRectangle(pen, x + b.X * scale, y + b.Y * scale, b.Width * scale, b.Height * scale);
                            }
                            graphics.DrawString(row[1] + " s", SystemFonts.DefaultFont, Brushes.White, col * tileW + 4, tileH);
                            Console.WriteLine(string.Join("\t", shot.Key, row[1], w, h, string.Join(";", boxes)));
                        }
                    }
                    col++;
                }
                sheet.Save(Path.Combine(output, "faces-" + shot.Key + ".jpg"), ImageFormat.Jpeg);
            }
        }
    }
}
