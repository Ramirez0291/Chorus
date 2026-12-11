namespace Chorus.Desktop.Services;

// 开始菜单里的「Chorus」快捷方式：在设置里点一下就加上，以后从开始菜单搜 Chorus 就能打开，不用碰命令行。
internal static class Shortcut
{
    private static string LinkPath => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Chorus.lnk");
    private static string ExePath => Environment.ProcessPath ?? Path.Combine(AppContext.BaseDirectory, "Chorus.exe");

    public static bool Exists() => File.Exists(LinkPath);

    public static void Create()
    {
        var type = Type.GetTypeFromProgID("WScript.Shell") ?? throw new InvalidOperationException("这台机器上没有 WScript.Shell");
        dynamic shell = Activator.CreateInstance(type)!;
        try
        {
            dynamic link = shell.CreateShortcut(LinkPath);
            link.TargetPath = ExePath;
            link.WorkingDirectory = AppContext.BaseDirectory;
            link.IconLocation = Path.Combine(AppContext.BaseDirectory, "Assets", "Chorus.ico");
            link.Description = "Chorus：看各家 Agent 的协作状态、历史调用和待批事项";
            link.Save();
        }
        finally
        {
            System.Runtime.InteropServices.Marshal.FinalReleaseComObject(shell);
        }
        Log.Info($"开始菜单快捷方式已添加：{LinkPath} → {ExePath}");
    }

    public static void Remove()
    {
        if (File.Exists(LinkPath)) File.Delete(LinkPath);
        Log.Info("开始菜单快捷方式已移除");
    }
}
