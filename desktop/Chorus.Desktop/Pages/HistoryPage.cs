using Chorus.Desktop.Models;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Chorus.Desktop.Pages;

// 历史：派遣记录（可筛选、往前翻）、用量（按天按厂商）、审计事件流
internal sealed partial class HistoryPage : PageBase
{
    private string _tab;
    private bool _needsWeekRender;
    private string _vendor = "";
    private string _status = "";
    private int _days = 14;
    private readonly List<DispatchView> _dispatches = new();
    private long? _dispatchNext;
    private readonly List<AuditView> _events = new();
    private long? _eventNext;

    public HistoryPage(string tab = "week") : base(tab == "usage" ? "Chorus 派遣用量" : null)
    {
        _tab = tab;
        HeaderLeft.Children.Add(Ui.Tabs([("项目回顾", "week"), ("协作记录", "recap"), ("项目协作图", "projects"), ("执行记录", "dispatches"), ("审计日志", "audit")], _tab, picked =>
        {
            _tab = picked;
            _needsWeekRender = true;
            _ = Refresh(force: true);
        }));
        UpdateHeaderVisibility();
    }

    protected override async Task Load()
    {
        switch (_tab)
        {
            case "week":
                await LoadWeek();
                break;
            case "projects":
                await LoadProjects();
                break;
            case "recap":
                await LoadRecap();
                break;
            case "usage":
                await LoadUsage();
                break;
            case "audit":
                await LoadAudit();
                break;
            default:
                await LoadDispatches();
                break;
        }
    }

    private static ComboBox Picker(IEnumerable<(string Label, string Value)> options, string current, Action<string> onChange)
    {
        var box = new ComboBox { MinWidth = 120 };
        foreach (var (label, value) in options)
        {
            var item = new ComboBoxItem { Content = label, Tag = value };
            box.Items.Add(item);
            if (value == current) box.SelectedItem = item;
        }
        box.SelectionChanged += (_, _) =>
        {
            if (box.SelectedItem is ComboBoxItem it) onChange((string)it.Tag);
        };
        return box;
    }

    private async Task LoadDispatches()
    {
        var page = await Svc.Call<DispatchPage>("dispatches", new { limit = 40, vendor = Nullable(_vendor), status = Nullable(_status) });
        if (Unchanged(new { _tab, _vendor, _status, page })) return;
        _dispatches.Clear();
        _dispatches.AddRange(page.Items);
        _dispatchNext = page.NextBefore;
        RenderDispatches();
    }

    private void RenderDispatches()
    {
        Begin();
        var vendor = Picker(new[] { ("全部厂商", ""), ("Codex", "codex"), ("Claude", "claude"), ("agy", "agy") }, _vendor, v =>
        {
            _vendor = v;
            _ = Refresh(force: true);
        });
        var status = Picker(new[] { ("全部状态", ""), ("成功", "succeeded"), ("失败", "failed"), ("运行中", "running"), ("待对账", "unknown"), ("已放弃", "abandoned") }, _status, v =>
        {
            _status = v;
            _ = Refresh(force: true);
        });
        Add(Ui.H(8, vendor, status));
        if (_dispatches.Count == 0)
        {
            Add(Ui.Group(Ui.Row(Ui.Caption("没有符合条件的派遣。"))));
            return;
        }
        Add(Ui.Group(_dispatches.Select(d => Parts.DispatchRow(d, showTask: true, Tickers))));
        if (_dispatchNext is long before)
        {
            var more = new Button { Content = "再往前看 40 条", HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 8, 0, 0) };
            more.Click += async (_, _) =>
            {
                more.IsEnabled = false;
                var page = await Svc.Call<DispatchPage>("dispatches", new { limit = 40, before, vendor = Nullable(_vendor), status = Nullable(_status) });
                _dispatches.AddRange(page.Items);
                _dispatchNext = page.NextBefore;
                RenderDispatches();
            };
            Add(more);
        }
    }

    private async Task LoadUsage()
    {
        var u = await Svc.Call<UsageReport>("usage", new { days = _days });
        if (Unchanged(new { _tab, u })) return;
        Begin();
        var days = Picker(new[] { ("最近 7 天", "7"), ("最近 14 天", "14"), ("最近 30 天", "30") }, _days.ToString(), v =>
        {
            _days = int.Parse(v);
            _ = Refresh(force: true);
        });
        Add(Ui.Split(Ui.Caption($"{u.From} 到 {u.To}（本地日期）"), days));

        var t = u.Total;
        var rate = t.Dispatches == 0 ? "—" : $"{(t.Succeeded * 100.0 / Math.Max(1, t.Succeeded + t.Failed)):0}%";
        Add(Ui.StatStrip(
            ("派遣", t.Dispatches.ToString(), null, null),
            ("成功率", rate, $"成功 {t.Succeeded} · 失败 {t.Failed}", null),
            ("输入 Token", Fmt.Tokens(t.InputTokens), $"其中缓存命中 {Fmt.Tokens(t.CachedInputTokens)}", null),
            ("输出 Token", Fmt.Tokens(t.OutputTokens), null, null),
            ("花费", Fmt.Cost(t.CostUsd), "只有 Claude 的 CLI 上报费用", null),
            ("总耗时", Fmt.Duration(t.DurationMs), null, null)));
        if (t.WithoutUsage > 0) Add(Ui.Caption($"有 {t.WithoutUsage} 次派遣没有用量记录（旧版本或启动就失败了），不计入上面的 token。"));

        Add(Ui.SectionHeader("按厂商"));
        var totalTokens = Math.Max(1, u.ByVendor.Values.Sum(b => b.InputTokens + b.OutputTokens));
        var vendorRows = new List<UIElement>();
        foreach (var (vendor, b) in u.ByVendor.OrderByDescending(kv => kv.Value.InputTokens + kv.Value.OutputTokens))
        {
            var tokens = b.InputTokens + b.OutputTokens;
            var line = Ui.Split(
                Ui.H(8, Ui.Strong(Fmt.Vendor(vendor), wrap: false), Ui.Caption($"{b.Dispatches} 次 · 成功 {b.Succeeded} · 失败 {b.Failed}", wrap: false)),
                Ui.Caption(Ui.Meta($"{Fmt.Tokens(tokens)} tokens", b.CostUsd is null ? null : Fmt.Cost(b.CostUsd), Fmt.Duration(b.DurationMs)), wrap: false));
            vendorRows.Add(Ui.Row(Ui.V(8, line, Ui.Bar(tokens / (double)totalTokens, Tone.Accent))));
        }
        if (vendorRows.Count > 0) Add(Ui.Group(vendorRows));
        if (u.ByVendor.Count == 0) Add(Ui.Caption("这段时间没有派遣。"));

        Add(Ui.SectionHeader("按天"));
        var max = Math.Max(1, u.ByDay.Max(d => d.ByVendor.Values.Sum(b => b.InputTokens + b.OutputTokens)));
        var rows = Ui.V(10);
        foreach (var day in u.ByDay.AsEnumerable().Reverse())
        {
            var tokens = day.ByVendor.Values.Sum(b => b.InputTokens + b.OutputTokens);
            var count = day.ByVendor.Values.Sum(b => b.Dispatches);
            var g = new Grid { ColumnSpacing = 12 };
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(84) });
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(150) });
            var date = Ui.Caption(day.Date[5..], wrap: false);
            var bar = Ui.Bar(tokens / (double)max, Tone.Accent, 8);
            bar.VerticalAlignment = VerticalAlignment.Center;
            var label = Ui.Caption(count == 0 ? "—" : $"{count} 次 · {Fmt.Tokens(tokens)}", wrap: false);
            if (count > 0) ToolTipService.SetToolTip(label, string.Join("\n", day.ByVendor.Select(kv => $"{Fmt.Vendor(kv.Key)}：{kv.Value.Dispatches} 次 · {Fmt.Tokens(kv.Value.InputTokens + kv.Value.OutputTokens)}")));
            Grid.SetColumn(bar, 1);
            Grid.SetColumn(label, 2);
            g.Children.Add(date);
            g.Children.Add(bar);
            g.Children.Add(label);
            rows.Children.Add(g);
        }
        Add(Ui.Group(Ui.Row(rows)));
    }

    private async Task LoadAudit()
    {
        var page = await Svc.Call<ActivityPage>("activity", new { limit = 80 });
        if (Unchanged(new { _tab, page })) return;
        _events.Clear();
        _events.AddRange(page.Items);
        _eventNext = page.NextBefore;
        RenderAudit();
    }

    private void RenderAudit()
    {
        Begin();
        Add(Ui.Caption("Chorus 记下的每一件事：派遣、回报、审批、围栏拒收。鼠标停在一行上可以看原始细节。"));
        if (_events.Count == 0)
        {
            Add(Ui.Group(Ui.Row(Ui.Caption("还没有审计记录。"))));
            return;
        }
        Add(Ui.Group(_events.Select(ev => Parts.AuditRow(ev, showTask: true))));
        if (_eventNext is long before)
        {
            var more = new Button { Content = "再往前看 80 条", HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 8, 0, 0) };
            more.Click += async (_, _) =>
            {
                more.IsEnabled = false;
                var page = await Svc.Call<ActivityPage>("activity", new { limit = 80, before });
                _events.AddRange(page.Items);
                _eventNext = page.NextBefore;
                RenderAudit();
            };
            Add(more);
        }
    }

    private static string? Nullable(string s) => s == "" ? null : s;

    /// <summary>时间线上的一行：什么时候、谁、说了什么，三列对齐，从上往下扫一列就能找到</summary>
    private static Grid LogRow(string time, FrameworkElement who, FrameworkElement what)
    {
        var g = new Grid { ColumnSpacing = 12 };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(Ui.Wide(time.Length > 5 ? 72 : 36)) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(Ui.Wide(108)) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        var at = Ui.Num(Ui.Caption(time, wrap: false));
        at.Margin = new Thickness(0, 2, 0, 0);
        Grid.SetColumn(who, 1);
        Grid.SetColumn(what, 2);
        g.Children.Add(at);
        g.Children.Add(who);
        g.Children.Add(what);
        return g;
    }
}
