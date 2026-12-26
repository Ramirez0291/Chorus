using Chorus.Desktop.Models;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Chorus.Desktop.Pages;

internal sealed partial class HistoryPage
{
    private int _recapDays = 7;
    private int _limit = 100;
    private string _focus = "";

    private sealed class Recap
    {
        public List<Item> Items { get; set; } = new();
        public bool More { get; set; }
    }

    private sealed class Item
    {
        public string TaskId { get; set; } = "";
        public string? WorkflowId { get; set; }
        public string? Assignment { get; set; }
        public string? Role { get; set; }
        public string[] After { get; set; } = [];
        public string? RepoPath { get; set; }
        public string Title { get; set; } = "";
        public string At { get; set; } = "";
        public string? Actor { get; set; }
        public string Kind { get; set; } = "";
        public string Status { get; set; } = "";
        public string? Report { get; set; }
        public string Text { get; set; } = "";
        public long? DispatchId { get; set; }
        public string Group => WorkflowId == null ? TaskId : "workflow:" + WorkflowId;
        public DateTime Local => Fmt.Parse(At)?.LocalDateTime ?? DateTime.MinValue;
    }

    private async Task LoadProjects()
    {
        var days = _recapDays;
        Begin();
        Add(Ui.Caption("正在整理本机会话和项目记录…"));
        var projects = await Svc.Call<List<FlowProjectSummary>>("flowProjects", new { days });
        if (_tab != "projects" || days != _recapDays) return;
        Begin();
        Add(Picker(new[] { ("近 24 小时", "1"), ("近 7 天", "7"), ("近 30 天", "30") }, days.ToString(), value =>
        {
            _recapDays = int.Parse(value);
            _limit = 100;
            _ = Refresh(force: true);
        }));
        if (projects.Count == 0) Add(Ui.Caption("这段时间没有找到本地项目。"));
        else Add(Ui.Group(projects.Select(p => Ui.Row(Ui.V(4,
            Ui.Strong(p.Name), Ui.Caption(Ui.Meta(string.Join("、", p.Vendors.Select(Fmt.Vendor)),
                $"{p.SessionCount} 个会话", $"{p.DispatchCount} 次执行", p.UnmergedBranches > 0 ? $"{p.UnmergedBranches} 个分支未合并" : null)),
            Ui.Caption(p.RepoRoot ?? p.ProjectId)),
            () => App.Instance.Window!.OpenProjectFlowInWorkspace(p.RepoRoot ?? p.ProjectId, days: days), "查看协作图"))));
    }

    private async Task LoadRecap()
    {
        var days = _recapDays;
        var limit = _limit;
        var page = await Svc.Call<Recap>("recap", new { days, limit });
        if (_tab != "recap" || days != _recapDays || limit != _limit) return;
        if (Unchanged(new { _tab, days, limit, page, _focus })) return;
        Begin();
        var groups = page.Items.DistinctBy(i => i.Group).ToList();
        if (!groups.Any(i => i.Group == _focus)) _focus = "";
        var range = Picker(new[] { ("近 24 小时", "1"), ("近 7 天", "7"), ("近 30 天", "30") }, days.ToString(), value =>
        {
            _recapDays = int.Parse(value);
            _limit = 100;
            _ = Refresh(force: true);
        });
        var filter = Picker(new[] { ("全部任务", "") }.Concat(groups.Select(i => (i.Title, i.Group))), _focus, value =>
        {
            _focus = value;
            _ = Refresh(force: true);
        });
        filter.MaxWidth = 300;
        Add(Ui.H(8, range, filter));
        if (page.Items.Count == 0)
        {
            var connect = new Button { Content = "连接 Agent" };
            connect.Click += (_,_) => App.Instance.Window!.GoTo("personas");
            var open = new Button { Content = "浏览本机会话" };
            open.Click += (_,_) => App.Instance.Window!.GoTo("workspace");
            Add(Ui.Group(Ui.Row(Ui.V(8, Ui.Strong("这段时间还没有协作记录"),
                Ui.Caption("在已连接 Chorus 的 Agent 里试试说“请 Claude 复核这个方案，再把结论告诉我”。"),
                Ui.Caption("想回顾之前的工作？打开上方的「项目协作图」，查看各个 Agent 的本地会话。"), Ui.H(8, connect, open)))));
            return;
        }
        var items = page.Items.Where(i => _focus == "" || i.Group == _focus).ToList();
        var projects = items.Select(i => i.RepoPath).Where(p => !string.IsNullOrWhiteSpace(p)).Distinct().ToList();
        Button? graph = null;
        if (projects.Count == 1)
        {
            graph = new Button { Content = "查看项目协作图" };
            graph.Click += (_,_) => App.Instance.Window!.OpenProjectFlowInWorkspace(projects[0], days: days);
        }
        var waiting = items.Count(i => i.Kind == "question" && i.Status == "open" || i.Kind == "approval" && i.Status == "pending");
        Add(Ui.Split(Ui.Caption(Ui.Meta($"{items.Select(i => i.Group).Distinct().Count()} 个任务", $"{items.Count} 条记录", waiting > 0 ? $"{waiting} 项待确认" : null,
            page.More ? $"已加载最近 {limit} 条" : null)), graph));
        foreach (var day in items.GroupBy(i => i.Local.Date))
        {
            var label = day.Key == DateTime.Today ? "今天" : day.Key == DateTime.Today.AddDays(-1) ? "昨天" : day.Key.ToString("M 月 d 日");
            Add(Ui.SectionHeader(label));
            Add(Ui.Group(day.Select(RecapRow)));
        }
        if (page.More && limit < 1000)
        {
            var more = new Button { Content = "加载更早的记录" };
            more.Click += (_,_) => { _limit += 100; _ = Refresh(force: true); };
            Add(more);
        }
    }

    private static FrameworkElement RecapRow(Item i)
    {
        var (label, tone) = i.Kind switch
        {
            "plan" => ("安排任务", Tone.Neutral),
            "start" when i.Status == "pending" => ("等待启动", Tone.Neutral),
            "start" => (i.Text == "write" ? "开始修改" : "开始分析", Tone.Accent),
            "finish" when i.Status == "failed" => ("执行失败", Tone.Critical),
            "finish" when i.Status == "abandoned" => ("已中止", Tone.Neutral),
            "finish" when i.Status != "succeeded" || i.Report == "missing" => ("结果待核对", Tone.Caution),
            "finish" when i.Report == "question" => ("提出问题", Tone.Caution),
            "finish" => ("执行完成", Tone.Success),
            "approval" => (i.Status == "pending" ? "等待审批" : "申请审批", Tone.Caution),
            "decision" => (i.Status == "approved" ? "已批准" : "已拒绝", Tone.Neutral),
            "contract" => ("任务规则", Tone.Neutral),
            "artifact_ref" => ("交付成果", Tone.Accent),
            "message" => ("同事留言", Tone.Neutral),
            "question" => (i.Status == "open" ? "等待回答" : "已处理", Tone.Caution),
            _ => ("进展", Tone.Accent),
        };
        var actor = i.Actor?.Split('#')[0];
        var line = Ui.H(10, Ui.Caption(i.Local.ToString("HH:mm")), Ui.Badge(label, tone),
            string.IsNullOrEmpty(actor) ? null : Ui.Caption(Fmt.Vendor(actor)));
        var content = Ui.V(4, line, Ui.Strong(Ui.Meta(i.Title, i.Role)));
        if (i.Kind == "start" && i.After.Length > 0)
            content.Children.Add(Ui.Caption("前置步骤 · " + string.Join("、", i.After)));
        var text = i.Kind == "plan" ? i.Assignment ?? i.Text : i.Text;
        if (i.Kind == "finish" && i.Status == "failed")
            text = text.Contains("登录 Antigravity CLI") ? "请先登录 Antigravity CLI，再重试此步骤。"
                : text.StartsWith("timeout:") ? "等待回复超时，已停止本次执行。"
                : text.StartsWith("start_failed:") ? "无法启动 Agent，请检查是否已安装并登录。"
                : "打开执行详情查看失败原因。";
        if (i.Kind != "start" && text.Length > 0)
            content.Children.Add(Ui.Text(text, "SecondaryText", maxLines: 3));
        return Ui.Row(content, () => {
            if (i.DispatchId is long id) Parts.OpenDispatch(id);
            else Parts.OpenTask(i.TaskId);
        }, i.DispatchId.HasValue ? "查看执行详情" : "查看任务");
    }
}
