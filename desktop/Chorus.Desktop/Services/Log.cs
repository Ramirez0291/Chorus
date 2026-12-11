using System.Text;

namespace Chorus.Desktop.Services;

// 一个很小的日志：%LOCALAPPDATA%\Chorus\desktop.log，只记启动、连接、通知这类事件，方便排查「为什么没弹通知」。
// 不记任何来自 worker 的内容。超过 256 KB 就从头写。
internal static class Log
{
    private static readonly object Gate = new();
    private static string FilePath => Path.Combine(AppSettings.Dir, "desktop.log");

    public static void Info(string message) => Write("INFO", message);

    public static void Error(string message, Exception? ex = null) => Write("ERROR", ex is null ? message : $"{message}：{ex.GetType().Name} {ex.Message}");

    private static void Write(string level, string message)
    {
        try
        {
            lock (Gate)
            {
                Directory.CreateDirectory(AppSettings.Dir);
                var info = new FileInfo(FilePath);
                var append = !info.Exists || info.Length < 256 * 1024;
                using var w = new StreamWriter(FilePath, append, new UTF8Encoding(false));
                w.WriteLine($"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss.fff} {level} {message}");
            }
        }
        catch
        {
            // 日志写不了就算了
        }
    }
}
