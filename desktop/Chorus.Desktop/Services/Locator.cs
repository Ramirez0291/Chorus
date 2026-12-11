using System.Text.Json;
using Microsoft.Win32;

namespace Chorus.Desktop.Services;

// 找 node.exe、Chorus 的 dist/cli/index.js 和数据目录。
// 程序一律用绝对路径启动：按裸名启动时 Windows 会先搜当前目录（和 Chorus 的 resolveBin 同一个道理）。
internal static class Locator
{
    public static string DefaultHome()
    {
        var env = Environment.GetEnvironmentVariable("CHORUS_HOME");
        return !string.IsNullOrWhiteSpace(env) ? Path.GetFullPath(env) : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".chorus");
    }

    /// <summary>进程自己的 PATH 加上注册表里最新的系统和用户 PATH（装完 Node 不必重新登录）</summary>
    private static IEnumerable<string> PathDirs()
    {
        var parts = new List<string>();
        void AddAll(string? value)
        {
            if (string.IsNullOrEmpty(value)) return;
            foreach (var p in Environment.ExpandEnvironmentVariables(value).Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                if (Path.IsPathFullyQualified(p) && !parts.Contains(p, StringComparer.OrdinalIgnoreCase)) parts.Add(p);
            }
        }
        AddAll(Environment.GetEnvironmentVariable("PATH"));
        try
        {
            using var machine = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Control\Session Manager\Environment");
            AddAll(machine?.GetValue("Path", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string);
            using var user = Registry.CurrentUser.OpenSubKey("Environment");
            AddAll(user?.GetValue("Path", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string);
        }
        catch
        {
            // 读不了注册表就只用进程自己的 PATH
        }
        return parts;
    }

    public static string? FindNode(AppSettings s)
    {
        if (!string.IsNullOrEmpty(s.NodePath) && File.Exists(s.NodePath)) return s.NodePath;
        foreach (var dir in PathDirs())
        {
            var candidate = Path.Combine(dir, "node.exe");
            if (File.Exists(candidate)) return candidate;
        }
        var programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        foreach (var candidate in new[]
                 {
                     Path.Combine(programFiles, "nodejs", "node.exe"),
                     Path.Combine(local, "Programs", "nodejs", "node.exe"),
                     Path.Combine(Environment.GetEnvironmentVariable("NVM_SYMLINK") ?? "", "node.exe"),
                 })
        {
            if (Path.IsPathFullyQualified(candidate) && File.Exists(candidate)) return candidate;
        }
        return null;
    }

    public static string? FindCli(AppSettings s)
    {
        if (!string.IsNullOrEmpty(s.CliScript) && File.Exists(s.CliScript)) return s.CliScript;
        // 从仓库里构建出来的应用：往上找 Chorus 的 package.json
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        for (var i = 0; i < 12 && dir is not null; i++, dir = dir.Parent)
        {
            var cli = Path.Combine(dir.FullName, "dist", "cli", "index.js");
            if (File.Exists(cli) && IsChorusPackage(Path.Combine(dir.FullName, "package.json"))) return cli;
        }
        // npm install -g 装的
        var global = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "npm", "node_modules", "chorus", "dist", "cli", "index.js");
        return File.Exists(global) ? global : null;
    }

    private static bool IsChorusPackage(string packageJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(packageJson));
            return doc.RootElement.TryGetProperty("name", out var name) && name.GetString() == "chorus";
        }
        catch
        {
            return false;
        }
    }

    /// <summary>界面上显示用：用户目录换成 ~</summary>
    public static string Tilde(string path)
    {
        var profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        return path.StartsWith(profile, StringComparison.OrdinalIgnoreCase) ? "~" + path[profile.Length..] : path;
    }
}
