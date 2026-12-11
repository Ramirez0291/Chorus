using System.Text.Json;
using Microsoft.Win32;

namespace Chorus.Desktop.Services;

// 这个应用自己的偏好（主题、通知、托盘、数据目录），存在 %LOCALAPPDATA%\Chorus\desktop.json。
// Chorus 本身的设置（派遣默认值、审批有效期）在数据目录的 config.json 里，经 bridge 读写。
internal sealed class AppSettings
{
    /// <summary>看哪个数据目录；null 表示默认（CHORUS_HOME 或 ~/.chorus）</summary>
    public string? Home { get; set; }
    /// <summary>system / light / dark</summary>
    public string Theme { get; set; } = "system";
    public bool Notify { get; set; } = true;
    public bool NotifySound { get; set; } = true;
    /// <summary>新审批时在屏幕右下角弹小窗（不受 Windows 勿扰影响）</summary>
    public bool PopupApprovals { get; set; } = true;
    public bool CloseToTray { get; set; } = true;
    public bool TrayHintShown { get; set; }
    /// <summary>手动指定的 node.exe；null 表示自动找</summary>
    public string? NodePath { get; set; }
    /// <summary>手动指定的 dist/cli/index.js；null 表示自动找</summary>
    public string? CliScript { get; set; }

    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web) { WriteIndented = true };

    public static string Dir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Chorus");
    private static string FilePath => Path.Combine(Dir, "desktop.json");

    public static AppSettings Load()
    {
        try
        {
            if (File.Exists(FilePath)) return JsonSerializer.Deserialize<AppSettings>(File.ReadAllText(FilePath), Options) ?? new AppSettings();
        }
        catch
        {
            // 文件坏了就用默认值，不让它拖垮启动
        }
        return new AppSettings();
    }

    public void Save()
    {
        Directory.CreateDirectory(Dir);
        var tmp = Path.Combine(Dir, $"desktop.json.{Guid.NewGuid():N}.tmp");
        File.WriteAllText(tmp, JsonSerializer.Serialize(this, Options));
        File.Move(tmp, FilePath, overwrite: true);
    }
}

// 开机启动：写当前用户的 Run 键，带 --background 只进托盘、不弹窗口
internal static class Autostart
{
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string ValueName = "Chorus";

    private static string ExePath => Environment.ProcessPath ?? Path.Combine(AppContext.BaseDirectory, "Chorus.exe");

    public static bool IsEnabled()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKey);
        return key?.GetValue(ValueName) is string v && v.Contains(ExePath, StringComparison.OrdinalIgnoreCase);
    }

    public static void Set(bool enabled)
    {
        using var key = Registry.CurrentUser.CreateSubKey(RunKey);
        if (enabled) key.SetValue(ValueName, $"\"{ExePath}\" --background");
        else key.DeleteValue(ValueName, throwOnMissingValue: false);
    }
}
