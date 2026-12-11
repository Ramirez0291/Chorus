using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace Chorus.Desktop.Services;

// 桌面端的人类主动编排动作：通过受控参数列表直接调用 chorus CLI（绝不经 shell 拼字符串，也不代替人类做终端审批）。
internal static class ChorusCli
{
    public sealed record CliResult(bool Ok, string Stdout, string Stderr, string? ErrorMessage)
    {
        public JsonElement? Json
        {
            get
            {
                try
                {
                    if (string.IsNullOrWhiteSpace(Stdout)) return null;
                    using var doc = JsonDocument.Parse(Stdout);
                    return doc.RootElement.Clone();
                }
                catch
                {
                    return null;
                }
            }
        }
    }

    public static async Task<CliResult> RunAsync(IEnumerable<string> args, CancellationToken ct = default)
    {
        var svc = ChorusService.Instance;
        if (svc.NodePath is null || svc.CliPath is null)
            return new CliResult(false, "", "", "尚未找到 Node.js 或 Chorus CLI");

        var psi = new ProcessStartInfo(svc.NodePath)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
            WorkingDirectory = Directory.Exists(svc.Home) ? svc.Home : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
        };
        psi.ArgumentList.Add(svc.CliPath);
        foreach (var a in args) psi.ArgumentList.Add(a);
        psi.ArgumentList.Add($"--home={svc.Home}");
        psi.ArgumentList.Add("--json");

        using var proc = Process.Start(psi);
        if (proc is null) return new CliResult(false, "", "", "无法启动 Chorus CLI 进程");

        var stdoutTask = proc.StandardOutput.ReadToEndAsync(ct);
        var stderrTask = proc.StandardError.ReadToEndAsync(ct);
        await proc.WaitForExitAsync(ct);
        var stdout = (await stdoutTask).Trim();
        var stderr = (await stderrTask).Trim();

        if (proc.ExitCode == 0) return new CliResult(true, stdout, stderr, null);

        string? msg = null;
        if (!string.IsNullOrWhiteSpace(stderr))
        {
            try
            {
                using var doc = JsonDocument.Parse(stderr);
                if (doc.RootElement.TryGetProperty("error", out var err))
                {
                    if (err.ValueKind == JsonValueKind.Object && err.TryGetProperty("message", out var m)) msg = m.GetString();
                    else if (err.ValueKind == JsonValueKind.String) msg = err.GetString();
                }
            }
            catch
            {
                msg = stderr.Split('\n').LastOrDefault(l => !string.IsNullOrWhiteSpace(l))?.Trim();
            }
        }
        return new CliResult(false, stdout, stderr, msg ?? $"命令失败（退出码 {proc.ExitCode}）");
    }

    public static async Task<(string? TaskId, string? Error)> CreateTaskAsync(
        string title,
        string goal,
        string? repoPath = null,
        IEnumerable<string>? gates = null,
        string coordinator = "desktop")
    {
        var args = new List<string> { "task", "create", $"--title={title.Trim()}", $"--goal={goal.Trim()}", $"--coordinator={coordinator}" };
        if (!string.IsNullOrWhiteSpace(repoPath))
        {
            args.Add($"--repo={repoPath.Trim()}");
        }
        if (gates is not null)
        {
            foreach (var g in gates.Where(x => !string.IsNullOrWhiteSpace(x)))
            {
                args.Add($"--gate={g.Trim()}");
            }
        }
        var res = await RunAsync(args);
        if (!res.Ok) return (null, res.ErrorMessage);
        var id = res.Json?.TryGetProperty("taskId", out var t) == true ? t.GetString() : null;
        return (id, id is null ? "未返回任务 ID" : null);
    }

    public static async Task<(long? DispatchId, string? Error)> DispatchAsync(
        string taskId,
        string mode,
        string? tier = null,
        string? vendor = null,
        string? model = null,
        string? effort = null,
        string? instruction = null,
        bool replace = false)
    {
        var args = new List<string> { "dispatch", taskId, "--mode", mode, "--detach" };
        if (!string.IsNullOrWhiteSpace(tier))
        {
            args.Add("--tier");
            args.Add(tier.Trim());
        }
        else if (!string.IsNullOrWhiteSpace(vendor))
        {
            args.Add("--vendor");
            args.Add(vendor.Trim());
        }
        if (!string.IsNullOrWhiteSpace(model))
        {
            args.Add("--model");
            args.Add(model.Trim());
        }
        if (!string.IsNullOrWhiteSpace(effort))
        {
            args.Add("--effort");
            args.Add(effort.Trim());
        }
        if (!string.IsNullOrWhiteSpace(instruction))
        {
            args.Add($"--instruction={instruction.Trim()}");
        }
        if (replace) args.Add("--replace");

        var res = await RunAsync(args);
        if (!res.Ok) return (null, res.ErrorMessage);
        long? id = null;
        if (res.Json is { } root)
        {
            if (root.TryGetProperty("dispatchId", out var d1) && d1.TryGetInt64(out var n1)) id = n1;
            else if (root.TryGetProperty("dispatch", out var obj) && obj.TryGetProperty("dispatchId", out var d2) && d2.TryGetInt64(out var n2)) id = n2;
        }
        return (id, null);
    }

    public static async Task<string?> PostBoardAsync(string taskId, string kind, string body, string author = "human")
    {
        var res = await RunAsync(["post", taskId, "--kind", kind, $"--body={body.Trim()}", $"--author={author}"]);
        return res.Ok ? null : res.ErrorMessage;
    }

    public static async Task<string?> AbandonDispatchAsync(string taskId, long dispatchId, string reason = "桌面端手动中止")
    {
        var res = await RunAsync(["abandon", taskId, dispatchId.ToString(), $"--reason={reason}"]);
        return res.Ok ? null : res.ErrorMessage;
    }

    public static async Task<string?> ResetCircuitAsync(string taskId)
    {
        var res = await RunAsync(["reset-circuit", taskId]);
        return res.Ok ? null : res.ErrorMessage;
    }

    public static async Task<string?> CloseTaskAsync(string taskId, string status = "done")
    {
        var res = await RunAsync(["task", "close", taskId, "--status", status]);
        return res.Ok ? null : res.ErrorMessage;
    }
}
