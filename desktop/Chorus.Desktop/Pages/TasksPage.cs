using Chorus.Desktop.Models;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Chorus.Desktop.Pages;

internal sealed class TasksPage : PageBase
{
    private string _status = "open";

    public TasksPage() : base()
    {
        var bar = new SelectorBar();
        foreach (var (label, tag) in new[] { ("进行中", "open"), ("已完成", "done"), ("已取消", "cancelled"), ("全部", "all") })
        {
            var item = new SelectorBarItem { Text = label, Tag = tag };
            bar.Items.Add(item);
            if (tag == _status) bar.SelectedItem = item;
        }
        bar.SelectionChanged += (s, e) =>
        {
            _status = (string)s.SelectedItem.Tag;
            _ = Refresh(force: true);
        };
        HeaderLeft.Children.Add(bar);
        UpdateHeaderVisibility();
    }

    protected override async Task Load()
    {
        var list = await Svc.Call<List<TaskSummaryView>>("tasks", new { status = _status });
        if (Unchanged(new { _status, list })) return;
        Begin();
        if (list.Count == 0)
        {
            Add(Ui.Group(Ui.Row(Ui.WithIcon(Ui.Icon(""), Ui.V(2,
                Ui.Strong(_status == "open" ? "没有进行中的任务" : "这里还是空的"),
                Ui.Caption(_status == "open" ? "主 Agent 建了任务、派了活，就会出现在这里。" : "换个筛选看看。"))))));
            return;
        }
        Add(Ui.Group(list.Select(Parts.TaskRow)));
    }
}

// 一个任务的全部：基本信息、审批、派遣、布告板、各家会话、常用命令
internal sealed class TaskPage(string taskId) : PageBase("任务")
{
    protected override async Task Load()
    {
        var t = await Svc.Call<TaskDetailView>("task", new { taskId });
        if (Unchanged(t)) return;
        Begin();
        SetTitle(t.Title);
        SetSubtitle(Ui.Meta(t.TaskId, Fmt.TaskStatus(t.Status), $"协调者 {t.Coordinator}"));

        if (t.CircuitOpen)
        {
            Add(new InfoBar
            {
                Severity = InfoBarSeverity.Error,
                Title = $"连续失败 {t.RecentFailures} 次，已熔断",
                Message = "确认问题解决后，在终端里重置熔断才能继续派遣（命令在最下面的「常用命令」里）。",
                IsOpen = true,
                IsClosable = false,
            });
        }

        var facts = new List<(string, string)> { ("目标", t.Goal) };
        if (t.RepoPath is not null) facts.Add(("仓库", t.RepoPath));
        if (t.BaseRef is not null) facts.Add(("基线", t.BaseRef));
        if (t.Gates.Count > 0) facts.Add(("门禁", string.Join("\n", t.Gates)));
        facts.Add(("派遣", $"{t.Counts.Dispatches} 次 · 成功 {t.Counts.Succeeded} · 失败 {t.Counts.Failed}" + (t.Counts.Unknown > 0 ? $" · 待对账 {t.Counts.Unknown}" : "")));
        facts.Add(("创建", $"{Fmt.Clock(t.CreatedAt)}（{Fmt.Relative(t.CreatedAt)}）"));
        facts.Add(("更新", Fmt.Relative(t.UpdatedAt)));
        Add(Ui.Group(Ui.Row(Ui.KeyValues(facts, 56))));

        var pending = t.Approvals.Where(a => a.Status == "pending").ToList();
        if (t.Approvals.Count > 0)
        {
            Add(Ui.SectionHeader("审批", pending.Count > 0 ? $"{pending.Count} 条等你确认" : $"{t.Approvals.Count} 条"));
            if (pending.Count > 0) Add(Ui.Group(pending.Select(a => Parts.Approval(a, Tickers))));
            var done = t.Approvals.Where(a => a.Status != "pending").ToList();
            if (done.Count > 0) Add(Ui.Expander("approvals-done", $"已处理的 {done.Count} 条", Ui.Group(done.Select(a => Parts.Approval(a, Tickers))), Expanded, defaultOpen: pending.Count == 0 && done.Count <= 3));
            if (t.Omitted.Approvals > 0) Add(Ui.Caption($"还有 {t.Omitted.Approvals} 条更早的审批没显示。"));
        }

        Add(Ui.SectionHeader("派遣", t.Dispatches.Count > 0 ? $"{t.Dispatches.Count + t.Omitted.Dispatches} 次" : "还没派遣过"));
        if (t.Dispatches.Count > 0) Add(Ui.Group(t.Dispatches.Select(d => Parts.DispatchRow(d, showTask: false, Tickers))));
        if (t.Omitted.Dispatches > 0) Add(Ui.Caption($"只显示最新 {t.Dispatches.Count} 次，更早的 {t.Omitted.Dispatches} 次在「历史」里查。"));

        if (t.Board.Count > 0)
        {
            Add(Ui.SectionHeader("布告板", $"{t.Board.Count + t.Omitted.BoardEntries} 条"));
            // 硬约束永远进交接包，放最上面；其余新的在前
            var ordered = t.Board.Where(b => b.Kind == "contract" && b.Status == "open").Reverse()
                .Concat(t.Board.Where(b => !(b.Kind == "contract" && b.Status == "open")).Reverse());
            Add(Ui.Group(ordered.Select(e => Parts.BoardEntry(e, Expanded))));
            if (t.Omitted.BoardEntries > 0) Add(Ui.Caption($"还有 {t.Omitted.BoardEntries} 条更早的条目没显示（硬约束全在上面）。"));
        }

        if (t.Sessions.Count > 0)
        {
            Add(Ui.SectionHeader("各家会话"));
            Add(Ui.Group(t.Sessions.Select(Parts.Session)));
        }

        if (t.Actions.Count > 0)
        {
            Add(Ui.SectionHeader("常用命令", "复制到终端里执行"));
            Add(Ui.Group(Ui.Row(Ui.CommandList(t.Actions))));
        }
    }
}
