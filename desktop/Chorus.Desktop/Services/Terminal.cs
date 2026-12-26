using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;

namespace Chorus.Desktop.Services;

// 「去终端批准/拒绝」：开一个新的 PowerShell 窗口跑 chorus approve/deny。
// 应用自己从不批准：chorus approve 会先显示审批内容，再要人在终端里亲手把审批 id 输一遍，输对了才算数。
// 脚本里只放应用自己知道的东西（node、脚本、数据目录的路径和校验过的审批 id），不放任何来自 worker 的文字。
internal static partial class Terminal
{
    [GeneratedRegex("^[A-Za-z0-9_-]{1,64}$")]
    private static partial Regex IdPattern();

    // 应用可能是 Agent 在它的 shell 里帮用户打开的，那边打的记号会一路带进新终端，chorus 就不认坐在这里的是本人。
    // 名单和 src/core/proc.ts 的 AGENT_SHELL 一致
    private static readonly string[] AgentShell =
        ["AI_AGENT", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_CI", "CODEX_SANDBOX", "ANTIGRAVITY_AGENT", "GEMINI_CLI", "CURSOR_AGENT", "COPILOT_CLI", "OPENCODE"];

    // PowerShell 单引号字面量：$ 不展开；弯单引号 ‘ ’ ‚ ‛ 也算单引号，要双写（和 src/panel/commands.ts 一致）
    public static string Quote(string s)
    {
        var sb = new StringBuilder("'");
        foreach (var c in s)
        {
            sb.Append(c);
            if (c is '\'' or '‘' or '’' or '‚' or '‛') sb.Append(c);
        }
        return sb.Append('\'').ToString();
    }

    public static string? DecideApproval(string verb, string approvalId)
    {
        var svc = ChorusService.Instance;
        if (!IdPattern().IsMatch(approvalId)) return "审批 id 不对";
        if (svc.NodePath is null || svc.CliPath is null) return "还没找到 Node.js 或 Chorus";
        var cmd = verb == "deny" ? "deny" : "approve";
        var word = cmd == "approve" ? "批准" : "拒绝";
        var script = new StringBuilder()
            .AppendLine($"$Host.UI.RawUI.WindowTitle = {Quote($"Chorus · {word} {approvalId}")}")
            .AppendLine("Write-Host ''")
            .AppendLine($"Write-Host {Quote($"  要{word}这条审批，需要你在这里亲手确认。")} -ForegroundColor Yellow")
            .AppendLine($"Write-Host {Quote("  下面会显示审批内容；确认无误后，把审批 id 再输入一遍。")} -ForegroundColor DarkGray")
            .AppendLine("Write-Host ''")
            .AppendLine($"Remove-Item {string.Join(", ", AgentShell.Select(n => $"Env:{n}"))} -ErrorAction SilentlyContinue")
            .AppendLine($"& {Quote(svc.NodePath)} {Quote(svc.CliPath)} {cmd} {Quote(approvalId)} --home {Quote(svc.Home)}")
            .AppendLine("Write-Host ''")
            .AppendLine($"Write-Host {Quote("  完成了，可以关掉这个窗口。")} -ForegroundColor DarkGray")
            .ToString();
        return Launch($"Chorus · {word}", script, svc.Home);
    }

    /// <summary>开一个新终端窗口跑这段 PowerShell。返回 null 表示成功，否则是出错说明</summary>
    public static string? Launch(string title, string script, string? workingDir)
    {
        // -EncodedCommand：UTF-16LE 的 base64，没有任何引号和分号要转义
        var encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(script));
        var powershell = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
        var wt = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "WindowsApps", "wt.exe");
        var cwd = workingDir is not null && Directory.Exists(workingDir) ? workingDir : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        try
        {
            ProcessStartInfo psi;
            if (File.Exists(wt))
            {
                psi = new ProcessStartInfo(wt) { UseShellExecute = false, WorkingDirectory = cwd };
                foreach (var a in new[] { "-w", "new", "new-tab", "--title", title, "--suppressApplicationTitle", "-d", cwd.Contains(';') ? "." : cwd, powershell, "-NoLogo", "-NoExit", "-EncodedCommand", encoded })
                    psi.ArgumentList.Add(a);
            }
            else
            {
                psi = new ProcessStartInfo(powershell) { UseShellExecute = false, CreateNoWindow = false, WorkingDirectory = cwd };
                foreach (var a in new[] { "-NoLogo", "-NoExit", "-EncodedCommand", encoded }) psi.ArgumentList.Add(a);
            }
            Process.Start(psi)?.Dispose();
            return null;
        }
        catch (Exception ex)
        {
            return ex.Message;
        }
    }

    public static void OpenFolder(string path)
    {
        if (!Directory.Exists(path)) return;
        var explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
        var psi = new ProcessStartInfo(explorer) { UseShellExecute = false };
        psi.ArgumentList.Add(path);
        Process.Start(psi)?.Dispose();
    }
}
