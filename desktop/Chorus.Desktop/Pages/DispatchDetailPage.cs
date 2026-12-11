using Chorus.Desktop.Models;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Chorus.Desktop.Pages;

// 一次派遣的现场：结论、门禁、改动、worker 最后的话、事件时间线、常用命令
internal sealed class DispatchDetailPage(long dispatchId) : PageBase($"d{dispatchId}")
{
    private const int MaxShownChars = 40_000;

    protected override async Task Load()
    {
        var v = await Svc.Call<DispatchDetailView>("dispatch", new { dispatchId });
        if (Unchanged(v)) return;
        Begin();
        var d = v.Dispatch;
        SetTitle(Ui.Meta($"d{d.DispatchId}", Fmt.Vendor(d.Vendor), Fmt.Mode(d.Mode)));
        SetSubtitle(d.TaskTitle);

        var tone = Fmt.DispatchTone(d.Status);
        var openTask = new HyperlinkButton { Content = "打开任务" };
        openTask.Click += (_, _) => Parts.OpenTask(d.TaskId);
        var statusLine = Ui.H(8, Ui.Badge(Fmt.DispatchStatus(d.Status), tone));
        if (!d.IsActive && d.Status is "running" or "pending") statusLine.Children.Add(Ui.Badge("已被替换", Tone.Neutral));
        if (d.HasQuestion) statusLine.Children.Add(Ui.Badge("提了问题", Tone.Caution));
        if (d.StaleRejections > 0) statusLine.Children.Add(Ui.Badge($"拒收迟到回报 {d.StaleRejections} 次", Tone.Neutral));
        Add(Ui.Split(statusLine, openTask));

        var facts = new List<(string, string)>
        {
            ("开始", d.StartedAt is null ? "还没开始" : $"{Fmt.Clock(d.StartedAt)}（{Fmt.Relative(d.StartedAt)}）"),
        };
        if (d.EndedAt is not null) facts.Add(("结束", Fmt.Clock(d.EndedAt)));
        var durationText = Fmt.Duration(d.DurationMs);
        facts.Add(("耗时", durationText + (v.TimeoutMs is long tm ? $"（超时上限 {Fmt.Duration(tm)}）" : "")));
        if (d.Model is not null) facts.Add(("模型", d.Model));
        if (d.Usage is not null)
        {
            var u = d.Usage;
            facts.Add(("用量", $"输入 {Fmt.Tokens(u.InputTokens)}（缓存命中 {Fmt.Tokens(u.CachedInputTokens)}）· 输出 {Fmt.Tokens(u.OutputTokens)}" + (u.CostUsd is null ? "" : $" · {Fmt.Cost(u.CostUsd)}")));
        }
        if (d.Handoff is not null)
        {
            var h = d.Handoff;
            var mode = h.Mode == "resume" ? "续上原生会话，只推增量" : "完整简报";
            var resumed = d.Resumed switch { true => "，确实续上了", false => "，但没能续上", _ => "" };
            facts.Add(("交接包", $"{mode}{resumed} · {h.IncludedEntries} 条 · 约 {Fmt.Tokens(h.EstimatedTokens)} tokens" + (h.DroppedEntries > 0 ? $" · 因预算省略 {h.DroppedEntries} 条" : "")));
        }
        if (d.Model is not null || d.Effort is not null) facts.Add(("派遣配置", Ui.Meta(d.Model ?? "默认模型", d.Effort)));
        if (d.WorktreePath is not null) facts.Add(("worktree", d.WorktreePath));
        if (d.Branch is not null) facts.Add(("分支", d.Branch));
        if (d.Commit is not null) facts.Add(("提交", d.Commit));
        Add(Ui.Group(Ui.Row(Ui.KeyValues(facts, 72))));

        if (!string.IsNullOrWhiteSpace(d.Summary))
        {
            Add(Ui.SectionHeader("结论"));
            Add(Ui.Group(Ui.Row(Ui.Text(d.Summary!, null, select: true))));
        }
        if (!string.IsNullOrWhiteSpace(d.Error))
        {
            Add(Ui.SectionHeader(d.Status == "unknown" ? "为什么结果未知" : "失败原因"));
            Add(Ui.Group(Ui.Row(Ui.WithIcon(Ui.Icon("", "IconCritical"), Ui.Text(d.Error!, null, select: true)))));
        }

        if (d.Gates.Count > 0)
        {
            var passed = d.Gates.Count(g => g.Passed);
            Add(Ui.SectionHeader("门禁", $"{passed}/{d.Gates.Count} 通过"));
            var rows = new List<UIElement>();
            foreach (var g in d.Gates)
            {
                var icon = g.Passed ? Ui.Icon("", "IconSuccess") : Ui.Icon("", "IconCritical");
                var meta = Ui.Meta(g.TimedOut ? "超时" : g.ExitCode is int code ? $"退出码 {code}" : null, g.DurationMs is long ms ? Fmt.Duration(ms) : null);
                var body = Ui.V(6, Ui.Split(Ui.Mono(g.Command), Ui.Caption(meta, wrap: false)));
                if (!string.IsNullOrEmpty(g.Output)) body.Children.Add(Ui.Expander($"gate:{g.Command}", "输出末尾", Ui.Code(g.Output!), Expanded, defaultOpen: !g.Passed));
                rows.Add(Ui.Row(Ui.WithIcon(icon, body)));
            }
            Add(Ui.Group(rows));
        }

        if (d.DiffStat is not null || v.Diff is not null)
        {
            Add(Ui.SectionHeader("改动", d.FilesChanged is int n ? $"{n} 个文件" : null));
            if (d.DiffStat is not null) Add(Ui.Code(d.DiffStat));
            if (v.Diff is not null)
            {
                var diff = v.Diff.Length > MaxShownChars ? v.Diff[..MaxShownChars] : v.Diff;
                var note = v.DiffTruncated || v.Diff.Length > MaxShownChars ? "（太长，只显示开头）" : "";
                Add(Ui.Expander("diff", $"完整补丁{note}", Ui.Code(diff), Expanded));
            }
        }

        if (!string.IsNullOrWhiteSpace(v.FinalText))
        {
            var text = v.FinalText!.Length > MaxShownChars ? v.FinalText[..MaxShownChars] : v.FinalText;
            Add(Ui.Expander("final", "worker 最后一条消息" + (v.FinalTruncated ? "（只显示末尾）" : ""), Ui.Text(text, null, select: true), Expanded));
        }
        if (!string.IsNullOrWhiteSpace(v.Instruction)) Add(Ui.Expander("instruction", "派遣时附加的指令", Ui.Text(v.Instruction!, null, select: true), Expanded));

        if (v.Approvals.Count > 0)
        {
            Add(Ui.SectionHeader("这次派遣提出的审批"));
            Add(Ui.Group(v.Approvals.Select(a => Parts.Approval(a, Tickers))));
        }
        if (v.Board.Count > 0)
        {
            Add(Ui.SectionHeader("写上布告板的", $"{v.Board.Count} 条"));
            Add(Ui.Group(v.Board.Select(e => Parts.BoardEntry(e, Expanded))));
        }
        if (v.Events.Count > 0)
        {
            Add(Ui.SectionHeader("事件", $"{v.Events.Count} 条"));
            Add(Ui.Group(v.Events.Select(ev => Parts.AuditRow(ev, showTask: false))));
        }
        if (v.Actions.Count > 0)
        {
            Add(Ui.SectionHeader("常用命令", "复制到终端里执行"));
            Add(Ui.Group(Ui.Row(Ui.CommandList(v.Actions))));
        }

        // 运行中：耗时每秒走
        var started = Fmt.Parse(d.StartedAt);
        if (d.Status is "running" or "pending" && started is not null)
        {
            Tickers.Add(() => SetSubtitle($"{d.TaskTitle} · 已运行 {Fmt.Duration((long)(DateTimeOffset.Now - started.Value).TotalMilliseconds)}"));
        }
    }
}
