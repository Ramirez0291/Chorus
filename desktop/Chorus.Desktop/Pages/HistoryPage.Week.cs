using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Shapes;
using Microsoft.UI.Xaml.Automation;

namespace Chorus.Desktop.Pages;

internal sealed partial class HistoryPage
{
    private sealed class Week
    {
        public List<long> Dates { get; set; } = [];
        public List<Project> Projects { get; set; } = [];
    }
    private sealed class Project
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public string Path { get; set; } = "";
        public List<Day> Days { get; set; } = [];
        public Digest? Digest { get; set; }
    }
    private sealed class Digest
    {
        public int Files { get; set; }
        public int Commits { get; set; }
        public string? GitNotice { get; set; }
        public List<Source> Outcomes { get; set; } = [];
        public List<Contribution> Contributors { get; set; } = [];
        public List<Source> Evidence { get; set; } = [];
    }
    private sealed class Contribution
    {
        public Source Sample { get; set; } = new();
        public int Files { get; set; }
        public bool Reported { get; set; }
        public List<string> Paths { get; set; } = [];
    }
    private sealed class Day
    {
        public int Count { get; set; }
        public int Files { get; set; }
        public Dictionary<string,int> Actors { get; set; } = new();
        public List<Source> Events { get; set; } = [];
    }
    private sealed class Source
    {
        public string? Ref { get; set; }
        public long At { get; set; }
        public string Actor { get; set; } = "";
        public string? Via { get; set; }
        public string? Role { get; set; }
        public string Kind { get; set; } = "";
        public string Text { get; set; } = "";
        public long? DispatchId { get; set; }
        public string? TaskId { get; set; }
    }

    private int _week; // 0 = 最近三个自然日
    private bool _openingSource;
    private string? _project;
    private int _day = -1;
    private Week? _loadedWeek;
    private string? _weekHome;
    private long _weekRequest;
    private string? _pendingKey;
    internal bool WeekPending => _tab == "week" && _loadedWeek is null && _pendingKey != null;
    private static DateTime LocalTime(long at) => DateTimeOffset.FromUnixTimeMilliseconds(at).LocalDateTime;

    // Indexing local history may take several seconds. Do not hold the page's
    // refresh queue (including tab navigation) while the bridge is scanning.
    private Task LoadWeek()
    {
        var key = $"{Svc.Home}|{_week}";
        if (key == _pendingKey) return Task.CompletedTask;
        _pendingKey = key;
        if (_weekHome != Svc.Home) { _loadedWeek = null; _project = null; _day = -1; }
        if (_loadedWeek is null)
        {
            Begin();
            Add(Ui.Card(Ui.H(12, new ProgressRing { IsActive = true, Width = 22, Height = 22 },
                Ui.Caption("正在整理本机会话和 Git 提交…"))));
        }
        else if (Body.Children.Count == 0 || _needsWeekRender) RenderWeek(_loadedWeek);
        _ = QueryWeek(++_weekRequest, _week, Svc.Home);
        return Task.CompletedTask;
    }

    private async Task QueryWeek(long request, int week, string home)
    {
        try
        {
            var data = await Svc.Call<Week>("week", new { week = Math.Max(1,week), days = week == 0 ? 3 : 7 });
            if (request != _weekRequest || _tab != "week" || week != _week) return;
            if (home != Svc.Home) { _pendingKey = null; await LoadWeek(); return; }
            _weekHome = home;
            _loadedWeek = data;
            if (!Unchanged(new { week, data })) RenderWeek(data);
        }
        catch (Exception ex)
        {
            if (request != _weekRequest || _tab != "week") return;
            Begin();
            var retry = new Button { Content = "重新加载" };
            retry.Click += (_,_) => _ = Refresh(force:true);
            Add(Ui.Card(Ui.V(8, Ui.Strong("暂时无法读取本机会话"), Ui.Note(ex.Message), retry)));
        }
        finally { if (request == _weekRequest) _pendingKey = null; }
    }

    private void RenderWeek(Week data)
    {
        _needsWeekRender = false;
        Begin();
        var dates = data.Dates.Select(LocalTime).ToList();
        var range = Picker(new[] { ("最近 3 天","0"), ("最近 7 天","1"), ("上一周","2"), ("两周前","3"), ("三周前","4") }, _week.ToString(), value =>
        {
            _week = int.Parse(value);
            _day = -1;
            _loadedWeek = null;
            _ = Refresh(force:true);
        });
        var dateLabel = Ui.Caption(Ui.Meta($"{dates[0]:M 月 d 日} — {dates[^1]:M 月 d 日}", $"{data.Projects.Count} 个项目"));
        if (data.Projects.Count == 0)
        {
            Add(Ui.H(12,range,dateLabel));
            var setup = new Button { Content = "连接 Agent" };
            setup.Click += (_,_) => App.Instance.Window!.GoTo("personas");
            Add(Ui.Card(Ui.V(10,Ui.Strong("这段时间没有找到记录"),Ui.Note("可以换个时间范围。部分客户端需要连接后主动上报，才能在这里看到进展。"),setup)));
            return;
        }
        var p = data.Projects.FirstOrDefault(x => x.Id == _project) ?? data.Projects[0];
        if (_project != p.Id || _day < 0) _day = p.Days.FindLastIndex(d => d.Count > 0);
        _project = p.Id;
        var picker = Picker(data.Projects.Select(x => (x.Name,x.Id)),p.Id, id =>
        {
            _project = id;
            _day = -1;
            RenderWeek(data);
        });
        picker.MaxWidth = 245;
        ToolTipService.SetToolTip(picker,p.Path);
        var open = new Button { Content = _week <= 1 ? "打开协作图" : "查看近 30 天协作图" };
        open.Click += (_,_) => App.Instance.Window!.OpenProjectFlowInWorkspace(p.Path,days:_week <= 1 ? 7 : 30);
        var connect = new Button { Content = "连接 Agent" };
        connect.Click += (_,_) => App.Instance.Window!.GoTo("personas");
        Add(Ui.Split(Ui.H(10,picker,range),Ui.H(8,connect,open)));
        if (data.Projects.Count == 1) Add(dateLabel);
        else
        {
            var menu = new MenuFlyout();
            foreach (var project in data.Projects)
            {
                var text = project.Digest?.Outcomes.LastOrDefault()?.Text ?? "查看每日记录";
                var choice = new MenuFlyoutItem { Text = $"{project.Name}    {text}" };
                ToolTipService.SetToolTip(choice, project.Path);
                choice.Click += (_,_) => { _project = project.Id; _day = -1; RenderWeek(data); };
                menu.Items.Add(choice);
            }
            var overview = new DropDownButton { Content = "全部项目进展", Flyout = menu };
            Add(Ui.H(10,dateLabel,overview));
        }
        if (p.Digest is { } digest) RenderDigest(digest);
        var actors = p.Days.SelectMany(d => d.Actors.Keys).Distinct().OrderByDescending(a => p.Days.Sum(d => d.Actors.GetValueOrDefault(a))).ToList();
        var peak = p.Days.Max(d => d.Actors.Values.DefaultIfEmpty(0).Max());
        var grid = new Grid { ColumnSpacing = 5 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(Ui.Wide(132)) });
        var labels = Ui.V(4,Ui.Caption("活动记录"));
        var cellHeight = Ui.Wide(32);
        labels.Children[0].SetValue(FrameworkElement.HeightProperty,cellHeight);
        foreach (var actor in actors)
        {
            var name = Ui.H(7,Ui.VendorDot(actor,8),Ui.Caption(Fmt.Vendor(actor),false));
            name.Height = cellHeight;
            labels.Children.Add(name);
        }
        labels.VerticalAlignment = VerticalAlignment.Center;
        grid.Children.Add(labels);
        for (int i = 0; i < dates.Count; i++)
        {
            var idx = i;
            var date = dates[i];
            var day = p.Days[i];
            grid.ColumnDefinitions.Add(new ColumnDefinition());
            var title = Ui.Caption(date.Date == DateTime.Today ? "今天" : date.ToString("M/d"));
            title.HorizontalAlignment = HorizontalAlignment.Center;
            title.Height = cellHeight;
            var col = Ui.V(4,title);
            foreach (var actor in actors)
            {
                var n = day.Actors.GetValueOrDefault(actor);
                var cell = new Grid { Height = cellHeight };
                cell.Children.Add(new Rectangle { Style = Ui.S(Ui.VendorStripeKey(actor)), RadiusX=5,RadiusY=5,
                    Opacity = n == 0 ? 0.04 : 0.12 + 0.32 * Math.Log(1+n)/Math.Log(1+peak) });
                var amount = Ui.Num(Ui.Text(n == 0 ? "·" : n.ToString("N0")));
                amount.HorizontalAlignment = HorizontalAlignment.Center;
                amount.VerticalAlignment = VerticalAlignment.Center;
                cell.Children.Add(amount);
                col.Children.Add(cell);
            }
            var button = new Button { Content = col, HorizontalAlignment=HorizontalAlignment.Stretch,
                HorizontalContentAlignment=HorizontalAlignment.Stretch, Style=Ui.S(i == _day ? "TabButtonSelectedStyle" : "TabButtonStyle"),
                Padding=new Thickness(4,6,4,6) };
            var hint = $"{date:M 月 d 日} · {day.Count} 条记录";
            AutomationProperties.SetName(button,hint);
            ToolTipService.SetToolTip(button,hint);
            button.Click += (_,_) => { _day = idx; RenderWeek(data); };
            Grid.SetColumn(button,i+1);
            grid.Children.Add(button);
        }
        Add(Ui.Card(Ui.V(8,grid,Ui.Caption("选择日期查看摘录。颜色越深，记录越多。")),new Thickness(14,8,14,12)));
        var selected = p.Days[_day];
        Add(Ui.SectionHeader(dates[_day].ToString("M 月 d 日"),Ui.Meta($"{selected.Count} 条记录",
            selected.Files > 0 ? $"{selected.Files} 个文件有编辑记录" : null, selected.Count > selected.Events.Count ? $"摘录 {selected.Events.Count} 条" : null)));
        if (selected.Count == 0) Add(Ui.Caption("这一天没有记录。"));
        else Add(Ui.Group(selected.Events.Select(e => WeekRow(e))));
    }

    private void RenderDigest(Digest digest)
    {
        var info = Ui.Meta(digest.Commits > 0 ? $"本地分支有 {digest.Commits} 次提交" : null,
            digest.Files > 0 ? $"{digest.Files} 个文件有编辑或上报记录" : null, digest.GitNotice);
        Add(Ui.SectionHeader("项目进展", info));
        if (digest.Outcomes.Count > 0) Add(Ui.Group(digest.Outcomes.Select(e => WeekRow(e,true))));
        else Add(Ui.Caption("这段时间没有找到成果记录。"));
        Add(Ui.SectionHeader("参与者与贡献","按来源汇总，提交单独列出"));
        if (digest.Contributors.Count == 0)
            Add(Ui.Caption("暂无可核实的参与者。仅凭提交或文件路径无法判断是哪位 Agent 修改的。"));
        else Add(Ui.Group(digest.Contributors.Select(c =>
        {
            var files = c.Files > 1 || (c.Files > 0 && c.Sample.Kind is not ("edit" or "reported"))
                ? $"{(c.Reported ? "上报" : "编辑")} {c.Files} 个文件：{string.Join("、",c.Paths)}{(c.Files > c.Paths.Count ? " …" : "")}"
                : null;
            return WeekRow(c.Sample,true,files);
        })));
        Add(Ui.SectionHeader("决定与讨论","对话摘录仅供核对，建议可能未被采纳"));
        if (digest.Evidence.Count == 0) Add(Ui.Caption("没有找到明确的决策依据。"));
        else Add(Ui.Group(digest.Evidence.Select(e => WeekRow(e,true))));
        Add(Ui.SectionHeader("每日记录"));
    }

    private FrameworkElement WeekRow(Source item, bool includeDate = false, string? detail = null)
    {
        var label = item.Kind switch
        {
            "request" => "提问", "answer" => "回复", "edit" => "文件改动", "plan" => "任务", "activity" => "会话摘要",
            "reported" => "上报文件", "attempt" => "改动未确认", "commit" => "本地提交", "decision" => "工作记忆中的决定",
            "instruction" => "派遣要求",
            "start" => "开始执行", "succeeded" => "执行结束", "failed" => "执行失败", "abandoned" => "已中止",
            "approval" => "申请审批", "approved" => "已批准", "denied" => "已拒绝",
            "question" => "追问", "milestone" => "进展", "contract" => "任务规则", "artifact_ref" => "成果", _ => "记录",
        };
        var content = LogRow(LocalTime(item.At).ToString(includeDate ? "M/d HH:mm" : "HH:mm"),
            Ui.V(4,Ui.VendorPill(item.Actor),Ui.Caption(item.Via is string via ? $"向 {Fmt.Vendor(via)} 提出请求" : Ui.Meta(item.Role,label))),
            Ui.V(4,Ui.Prose(item.Text,select:item.TaskId is null && item.Ref is null,maxLines:includeDate ? 2 : 3),
                detail is null ? null : Ui.Note(detail,maxLines:2)));
        if (item.Ref is string reference)
        {
            return Ui.Row(Ui.Split(content,Ui.Chevron()), async () =>
            {
                if (_openingSource) return;
                _openingSource = true;
                try
                {
                    var original = await Svc.Call<string>("weekSource",new { @ref = reference });
                    if (!IsLoaded || _tab != "week") return;
                    var dialog = new ContentDialog {
                        Title = Ui.Meta(Fmt.Vendor(item.Actor),LocalTime(item.At).ToString("M 月 d 日 HH:mm"),label),
                        Content = new ScrollViewer { Content = Ui.Prose(original,select:true),MaxHeight = 400 },
                        XamlRoot = XamlRoot, CloseButtonText = "关闭"
                    };
                    await dialog.ShowAsync();
                }
                catch (Exception ex) { App.Instance.ShowMessage("无法打开这条记录",ex.Message); }
                finally { _openingSource = false; }
            },"查看本机记录");
        }
        if (item.DispatchId is long dispatch) return Ui.Row(content,()=>Parts.OpenDispatch(dispatch),"查看执行详情");
        if (item.TaskId is string task) return Ui.Row(content,()=>Parts.OpenTask(task),"查看任务");
        return Ui.Row(content);
    }
}
