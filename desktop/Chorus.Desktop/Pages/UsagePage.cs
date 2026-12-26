using Chorus.Desktop.Models;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Shapes;

namespace Chorus.Desktop.Pages;

internal sealed class UsagePage : PageBase
{
    internal static readonly (string Label, string Value)[] Agents =
        [("Codex", "codex"), ("Claude Code", "claude"), ("Antigravity", "agy")];

    private readonly DispatcherTimer _refresh = new() { Interval = TimeSpan.FromSeconds(5) };
    private string _mode = "native"; // "native" | "dispatch"
    private string _vendor = "";
    private int _days = 1;
    private int _dispatchDays = 14;
    private readonly ComboBox _rangePicker;
    private readonly ComboBox _vendorPicker;
    private readonly ComboBox _dispatchRangePicker;

    public UsagePage()
    {
        // 分段器明确区分「本机原生」vs「Chorus 派遣」（PUNK #4）
        var modeBar = Ui.Tabs([("本机原生", "native"), ("Chorus 派遣", "dispatch")], _mode, picked =>
        {
            _mode = picked;
            SyncFilterVisibility();
            _ = Refresh(force: true);
        });

        _rangePicker = Picker("统计时段", [("24 小时", "1"), ("7 天", "7"), ("30 天", "30"), ("90 天", "90")], "1");
        _rangePicker.SelectionChanged += (_, _) =>
        {
            _days = int.Parse(Selected(_rangePicker));
            _ = Refresh(force: true);
        };
        _vendorPicker = Picker("Agent", [("全部 Agent", ""), .. Agents], "");
        _vendorPicker.SelectionChanged += (_, _) =>
        {
            _vendor = Selected(_vendorPicker);
            _ = Refresh(force: true);
        };
        _dispatchRangePicker = Picker("派遣统计时段", [("最近 7 天", "7"), ("最近 14 天", "14"), ("最近 30 天", "30")], "14");
        _dispatchRangePicker.SelectionChanged += (_, _) =>
        {
            _dispatchDays = int.Parse(Selected(_dispatchRangePicker));
            _ = Refresh(force: true);
        };

        var routesBtn = new Button
        {
            Content = Ui.H(6, Ui.Icon("\uE9E9", null, 13), new TextBlock { Text = "模型分配" }),
            Style = Ui.S("AccentButtonStyle"),
        };
        ToolTipService.SetToolTip(routesBtn, "为 Chorus 的快速/常规/深入档位分配 Agent、模型和 effort（仅影响 Chorus 派遣）");
        routesBtn.Click += (_, _) => Nav.Push(new ModelRoutesPage());

        HeaderLeft.Children.Add(modeBar);
        HeaderRight.Children.Add(_rangePicker);
        HeaderRight.Children.Add(_vendorPicker);
        HeaderRight.Children.Add(_dispatchRangePicker);
        HeaderRight.Children.Add(routesBtn);
        SyncFilterVisibility();
        UpdateHeaderVisibility();

        _refresh.Tick += (_, _) =>
        {
            if (_mode == "native" && App.Instance.Window?.AppWindow.IsVisible == true) _ = Refresh();
        };
        Loaded += (_, _) => _refresh.Start();
        Unloaded += (_, _) => _refresh.Stop();
    }

    private void SyncFilterVisibility()
    {
        var native = _mode == "native";
        _rangePicker.Visibility = native ? Visibility.Visible : Visibility.Collapsed;
        _vendorPicker.Visibility = native ? Visibility.Visible : Visibility.Collapsed;
        _dispatchRangePicker.Visibility = native ? Visibility.Collapsed : Visibility.Visible;
    }

    protected override async Task Load()
    {
        if (_mode == "dispatch")
        {
            await LoadDispatchUsage();
            return;
        }
        await LoadNativeUsage();
    }

    private async Task LoadNativeUsage()
    {
        var vendor = _vendor;
        var days = _days;
        var usage = await Svc.Call<NativeUsageReport>("nativeUsage", new { days, vendor });
        if (_mode != "native" || days != _days || vendor != _vendor || Unchanged(new { _mode, days, vendor, usage })) return;
        Begin();

        var latest = usage.Recent.FirstOrDefault();
        var statusLine = usage.Indexing
            ? "正在扫描本机 Codex / Claude Code / Antigravity 会话日志…"
            : latest is null
                ? "这个时段暂未读取到本机原生会话用量"
                : $"本机原生工具会话（不含重复加总）· 最近记录 {LocalTime(latest.At):MM-dd HH:mm:ss}";
        var refreshQuotas = Ui.SmallLink("刷新三端额度");
        refreshQuotas.Click += async (_, _) =>
        {
            await Svc.Call<ProviderQuotasView>("providerQuotas", new { force = true });
            await Refresh(force: true);
            App.Instance.Window?.RefreshStatusBar();
        };
        Add(Ui.Split(Ui.Caption(statusLine), refreshQuotas));
        if (usage.Errors.Count > 0)
            Add(Ui.Caption($"部分来源未能完整读取：{string.Join("、", usage.Errors.Select(AgentLabel))}"));

        // 1. 紧凑四格数字条（去掉误导性的蓝点，PUNK #5）
        var total = usage.Total;
        Add(Ui.StatStrip(
            ("调用记录", total.Requests.ToString("N0"), null, null),
            ("总 Token", Fmt.Tokens(total.Tokens), "输入（含缓存读取）加输出", null),
            ("输入 / 缓存", $"{Fmt.Tokens(total.InputTokens)} / {Fmt.Tokens(total.CachedInputTokens)}", "输入 Token（包含缓存读取）", null),
            ("输出 Token", Fmt.Tokens(total.OutputTokens), null, null)));

        // 2. 三端实时额度横向卡片条（紧凑一排，留出首屏空间给模型分布，PUNK #2 & #5）
        if (usage.ProviderQuotas.Count > 0)
        {
            Add(Ui.SectionHeader("三端额度水位", "≥65% 警示 · ≥85% 告急"));
            Add(ProviderQuotaStrip(usage.ProviderQuotas, compact: true));
        }

        // 3. 分色堆叠 + 纵轴刻度的 Token 趋势图（PUNK #5）
        if (total.Requests > 0 && usage.Daily.Count > 0)
        {
            var legend = Ui.H(12,
                Ui.H(4, Ui.VendorDot("codex", 7), Ui.Caption("Codex", wrap: false)),
                Ui.H(4, Ui.VendorDot("claude", 7), Ui.Caption("Claude", wrap: false)),
                Ui.H(4, Ui.VendorDot("agy", 7), Ui.Caption("Antigravity", wrap: false)));
            Add(Ui.SectionHeader("Token 趋势", days == 1 ? "每小时（按 Agent 分色）" : "每日（按 Agent 分色）", legend));
            Add(StackedTrend(usage.Daily));
        }

        // 4. 模型与 effort 排行（首屏完整露出！）
        if (usage.Models.Count > 0)
        {
            Add(Ui.SectionHeader("模型与 effort", usage.Models.Count > 12 ? "按 Token 取前 12 项" : $"{usage.Models.Count} 项"));
            Add(Ui.Group(usage.Models.Take(12).Select(m =>
            {
                var name = Ui.Line(8, 1,
                    Ui.VendorPill(m.Vendor, Fmt.VendorShort(m.Vendor)),
                    Ui.Text(m.Model ?? "模型未上报", null, wrap: false),
                    Ui.Caption(m.Effort ?? "默认 effort", wrap: false));
                return Ui.Row(Ui.V(8,
                    Ui.Split(
                        name,
                        Ui.Num(Ui.Caption($"{Fmt.Tokens(m.Tokens)} token · {m.Requests:N0} 条 · 均 {Fmt.Tokens(m.Tokens / Math.Max(1, m.Requests))}/条", wrap: false))),
                    VendorFractionBar(m.Tokens / (double)Math.Max(1, total.Tokens), m.Vendor, 5)));
            })));
        }

        // 5. 最近调用明细
        if (latest is not null)
        {
            Add(Ui.SectionHeader("最近调用", $"最新 {usage.Recent.Count} 条"));
            Add(Ui.Group(usage.Recent.Select(e => Ui.Row(Ui.Split(
                Ui.V(4,
                    Ui.Line(8, 1, Ui.VendorPill(e.Vendor, Fmt.VendorShort(e.Vendor)), Ui.Text(e.Model ?? AgentLabel(e.Vendor), null, wrap: false)),
                    Ui.Num(Ui.Caption(Ui.Meta(LocalTime(e.At).ToString("MM-dd HH:mm:ss"), e.Effort, e.Workspace, SessionLabel(e.Session))))),
                Ui.V(4,
                    RightCaption($"输入 {Fmt.Tokens(e.InputTokens)} · 输出 {Fmt.Tokens(e.OutputTokens)}"),
                    RightCaption($"缓存读取 {Fmt.Tokens(e.CachedInputTokens)}")), 24)))));
        }
    }

    /// <summary>行尾的数字：靠右对齐，上下两行的个位数在一条线上</summary>
    private static TextBlock RightCaption(string text)
    {
        var t = Ui.Num(Ui.Caption(text, wrap: false));
        t.HorizontalAlignment = HorizontalAlignment.Right;
        return t;
    }

    private async Task LoadDispatchUsage()
    {
        var days = _dispatchDays;
        var u = await Svc.Call<UsageReport>("usage", new { days });
        if (_mode != "dispatch" || days != _dispatchDays || Unchanged(new { _mode, days, u })) return;
        Begin();

        Add(Ui.Caption($"仅统计由 Chorus 启动的跨 Agent 派遣（{u.From} 至 {u.To}），不与本机原生会话重复加总。"));

        var t = u.Total;
        var rate = t.Dispatches == 0 ? "—" : $"{t.Succeeded * 100.0 / Math.Max(1, t.Succeeded + t.Failed):0}%";
        Add(Ui.StatStrip(
            ("派遣次数", t.Dispatches.ToString("N0"), null, null),
            ("成功率", rate, $"成功 {t.Succeeded} · 失败 {t.Failed}", t.Failed > 0 ? Tone.Caution : null),
            ("输入 / 输出", $"{Fmt.Tokens(t.InputTokens)} / {Fmt.Tokens(t.OutputTokens)}", $"缓存命中 {Fmt.Tokens(t.CachedInputTokens)}", null),
            ("上报花费", Fmt.Cost(t.CostUsd), "仅 Claude CLI 上报金额；Codex / Antigravity 走订阅", null),
            ("总耗时", Fmt.Duration(t.DurationMs), null, null)));

        if (t.WithoutUsage > 0)
            Add(Ui.Caption($"有 {t.WithoutUsage} 次派遣没有用量记录（旧版本或启动即失败）。"));

        Add(Ui.SectionHeader("按厂商"));
        if (u.ByVendor.Count == 0)
        {
            Add(Ui.Group(Ui.Row(Ui.Caption("这段时间没有 Chorus 派遣记录。通过常用 Agent 发起协作后，用量会显示在这里。"))));
        }
        else
        {
            var totalTokens = Math.Max(1, u.ByVendor.Values.Sum(b => b.InputTokens + b.OutputTokens));
            var rows = u.ByVendor
                .OrderByDescending(kv => kv.Value.InputTokens + kv.Value.OutputTokens)
                .Select(kv =>
                {
                    var (vendor, b) = kv;
                    var tokens = b.InputTokens + b.OutputTokens;
                    var line = Ui.Split(
                        Ui.H(8, Ui.VendorPill(vendor), Ui.Caption($"{b.Dispatches} 次 · 成功 {b.Succeeded} · 失败 {b.Failed}", wrap: false)),
                        Ui.Num(Ui.Caption(Ui.Meta($"{Fmt.Tokens(tokens)} tokens", b.CostUsd is null ? null : Fmt.Cost(b.CostUsd), Fmt.Duration(b.DurationMs)), wrap: false)));
                    return Ui.Row(Ui.V(8, line, VendorFractionBar(tokens / (double)totalTokens, vendor, 5)));
                });
            Add(Ui.Group(rows));
        }

        if (u.ByDay.Count > 0)
        {
            Add(Ui.SectionHeader("每日派遣 Token"));
            var max = Math.Max(1, u.ByDay.Max(d => d.ByVendor.Values.Sum(b => b.InputTokens + b.OutputTokens)));
            var rows = Ui.V(8);
            foreach (var day in u.ByDay.AsEnumerable().Reverse())
            {
                var tokens = day.ByVendor.Values.Sum(b => b.InputTokens + b.OutputTokens);
                var count = day.ByVendor.Values.Sum(b => b.Dispatches);
                var g = new Grid { ColumnSpacing = 12 };
                g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(Ui.Wide(44)) });
                g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(Ui.Wide(120)) });
                var date = Ui.Num(Ui.Caption(day.Date[5..], wrap: false));
                var bar = Ui.Bar(tokens / (double)max, Tone.Accent, 7);
                bar.VerticalAlignment = VerticalAlignment.Center;
                var label = RightCaption(count == 0 ? "—" : $"{count} 次 · {Fmt.Tokens(tokens)}");
                Grid.SetColumn(bar, 1);
                Grid.SetColumn(label, 2);
                g.Children.Add(date);
                g.Children.Add(bar);
                g.Children.Add(label);
                rows.Children.Add(g);
            }
            Add(Ui.Group(Ui.Row(rows)));
        }
    }

    /// <summary>三端实时额度条（同时用于用量页与模型分配页顶部，PUNK #2 & #5）</summary>
    internal static FrameworkElement ProviderQuotaStrip(IReadOnlyList<ProviderQuotaStatus> providers, bool compact)
    {
        var ordered = providers.Count > 0
            ? providers
            : [
                new ProviderQuotaStatus { Vendor = "codex", Status = "loading", Note = "读取中…" },
                new ProviderQuotaStatus { Vendor = "claude", Status = "loading", Note = "读取中…" },
                new ProviderQuotaStatus { Vendor = "agy", Status = "loading", Note = "读取中…" },
            ];

        var grid = new Grid { ColumnSpacing = 10 };
        for (var i = 0; i < ordered.Count; i++)
        {
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var p = ordered[i];
            var card = BuildQuotaCard(p, compact);
            Grid.SetColumn(card, i);
            grid.Children.Add(card);
        }
        return grid;
    }

    private static Border BuildQuotaCard(ProviderQuotaStatus p, bool compact)
    {
        var topWindow = p.Windows.OrderByDescending(w => w.UsedPercent).ThenBy(w => w.Minutes).FirstOrDefault();
        var secondWindow = p.Windows.Where(w => w != topWindow).OrderByDescending(w => w.UsedPercent).FirstOrDefault();

        var headLeft = Ui.H(6, Ui.VendorDot(p.Vendor, 8), Ui.Strong(Fmt.Vendor(p.Vendor), wrap: false));
        var headRight = topWindow is not null
            ? Ui.Num(Ui.Text($"{topWindow.UsedPercent:0.#}%", topWindow.UsedPercent >= 85 ? "StrongCritical" : topWindow.UsedPercent >= 65 ? "StrongWarn" : "BodyStrongTextBlockStyle", wrap: false))
            : Ui.Caption(p.Status == "loading" ? "读取中…" : "无读数", wrap: false);

        var body = Ui.V(8, Ui.Split(headLeft, headRight));

        if (topWindow is not null)
        {
            body.Children.Add(Ui.QuotaBar(topWindow.UsedPercent, p.Vendor, 6));
            var reset = Fmt.ResetShort(topWindow.ResetsAt);
            var primaryMeta = Ui.Meta(
                QuotaWindowShort(topWindow),
                string.IsNullOrEmpty(reset) ? null : $"{reset} 重置");
            var lines = Ui.V(4, Ui.Num(Ui.Caption(primaryMeta, wrap: false)));
            if (secondWindow is not null)
            {
                var r2 = Fmt.ResetShort(secondWindow.ResetsAt);
                lines.Children.Add(Ui.Num(Ui.Caption(Ui.Meta(QuotaWindowShort(secondWindow), $"{secondWindow.UsedPercent:0.#}%", r2 == "" ? null : $"{r2} 重置"), wrap: false)));
            }
            body.Children.Add(lines);
        }
        else
        {
            body.Children.Add(Ui.QuotaBar(0, p.Vendor, 6));
            body.Children.Add(Ui.Note(p.Note ?? (p.Status == "loading" ? "正在探测本机额度…" : "暂无可用额度读数")));
        }

        var tooltip = topWindow is null
            ? $"{Fmt.Vendor(p.Vendor)}：{p.Note ?? p.Status}"
            : string.Join("\n", p.Windows.Select(w => $"{w.Label}（{QuotaDuration(w.Minutes)}）：已用 {w.UsedPercent:0.#}%" + (string.IsNullOrEmpty(w.ResetsAt) ? "" : $" · {Fmt.Clock(w.ResetsAt)} 重置")));
        var card = Ui.Card(body, new Thickness(14, 12, 14, 12));
        ToolTipService.SetToolTip(card, tooltip);
        return card;
    }

    private static FrameworkElement StackedTrend(IReadOnlyList<NativeUsagePeriod> periods)
    {
        var chartHeight = Ui.Wide(76);
        var axisWidth = Ui.Wide(46);
        var maximum = Math.Max(1L, periods.Max(p => p.Tokens));

        // 左侧纵轴刻度（极值 / 中值 / 0）+ 右侧堆叠柱状图（PUNK #5）
        var outer = new Grid { ColumnSpacing = 8 };
        outer.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(axisWidth) });
        outer.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        // 刻度的字对准各自那条基准线（顶 / 中 / 底）：上下两个各往外让半行
        var half = Ui.Wide(8);
        var yAxis = new Grid { Height = chartHeight };
        foreach (var (value, at, margin) in new[]
        {
            (maximum, VerticalAlignment.Top, new Thickness(0, -half, 0, 0)),
            (maximum / 2, VerticalAlignment.Center, new Thickness(0)),
            (0L, VerticalAlignment.Bottom, new Thickness(0, 0, 0, -half)),
        })
        {
            var tick = Ui.Num(Ui.Caption(Fmt.Tokens(value), wrap: false));
            tick.HorizontalAlignment = HorizontalAlignment.Right;
            tick.VerticalAlignment = at;
            tick.Margin = margin;
            yAxis.Children.Add(tick);
        }
        outer.Children.Add(yAxis);

        var plot = new Grid { Height = chartHeight };
        // 背景基准线（顶 / 中 / 底）
        for (var lineIdx = 0; lineIdx < 3; lineIdx++)
        {
            var guide = new Rectangle
            {
                Style = Ui.S("Divider"),
                Opacity = lineIdx == 2 ? 0.8 : 0.35,
                VerticalAlignment = lineIdx == 0 ? VerticalAlignment.Top : lineIdx == 1 ? VerticalAlignment.Center : VerticalAlignment.Bottom,
            };
            plot.Children.Add(guide);
        }

        var bars = new Grid { Height = chartHeight, ColumnSpacing = periods.Count > 45 ? 2 : 4 };
        for (var i = 0; i < periods.Count; i++)
        {
            var p = periods[i];
            bars.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

            var stack = new StackPanel
            {
                VerticalAlignment = VerticalAlignment.Bottom,
                Spacing = 0,
            };

            if (p.Tokens <= 0)
            {
                stack.Children.Add(new Rectangle { Style = Ui.S("Divider"), Height = 2, Opacity = 0.4 });
            }
            else
            {
                var totalH = Math.Max(3.0, chartHeight * p.Tokens / maximum);
                var codex = p.ByVendor.GetValueOrDefault("codex");
                var claude = p.ByVendor.GetValueOrDefault("claude");
                var agy = p.ByVendor.GetValueOrDefault("agy");
                var sum = codex + claude + agy;

                if (sum <= 0)
                {
                    stack.Children.Add(new Rectangle { Style = Ui.S("StripeAccent"), Height = totalH, RadiusX = 2, RadiusY = 2 });
                }
                else
                {
                    // 从上到下堆叠：Antigravity（蓝） -> Claude（橙红） -> Codex（绿）
                    var segments = new (string Vendor, long Value)[] { ("agy", agy), ("claude", claude), ("codex", codex) };
                    foreach (var (v, val) in segments)
                    {
                        if (val <= 0) continue;
                        var segH = Math.Max(2.0, totalH * val / sum);
                        stack.Children.Add(new Rectangle
                        {
                            Style = Ui.S(Ui.VendorStripeKey(v)),
                            Height = segH,
                            RadiusX = 1.5,
                            RadiusY = 1.5,
                        });
                    }
                }
            }

            var detailParts = new List<string> { $"{p.Date} · {Fmt.Tokens(p.Tokens)} token · {p.Requests:N0} 条" };
            foreach (var (vLabel, vKey) in Agents)
            {
                var vTok = p.ByVendor.GetValueOrDefault(vKey);
                if (vTok > 0) detailParts.Add($"{vLabel}: {Fmt.Tokens(vTok)}");
            }
            var tip = string.Join("\n", detailParts);
            ToolTipService.SetToolTip(stack, tip);
            AutomationProperties.SetName(stack, tip);
            Grid.SetColumn(stack, i);
            bars.Children.Add(stack);
        }

        plot.Children.Add(bars);
        Grid.SetColumn(plot, 1);
        outer.Children.Add(plot);

        var midIdx = periods.Count / 2;
        var xAxis = new Grid { Margin = new Thickness(axisWidth + 8, 0, 0, 0) };
        xAxis.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        xAxis.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        xAxis.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        var xStart = Ui.Caption(ShortAxisDate(periods[0].Date), wrap: false);
        var xMid = new TextBlock { Text = ShortAxisDate(periods[midIdx].Date), Style = Ui.S("CaptionSecondary"), HorizontalAlignment = HorizontalAlignment.Center };
        var xEnd = new TextBlock { Text = ShortAxisDate(periods[^1].Date), Style = Ui.S("CaptionSecondary"), HorizontalAlignment = HorizontalAlignment.Right };
        Grid.SetColumn(xMid, 1);
        Grid.SetColumn(xEnd, 2);
        xAxis.Children.Add(xStart);
        xAxis.Children.Add(xMid);
        xAxis.Children.Add(xEnd);

        return Ui.Group(Ui.Row(Ui.V(6, outer, xAxis)));
    }

    private static string ShortAxisDate(string date) => date.Length > 5 ? date[5..] : date;

    private static FrameworkElement VendorFractionBar(double fraction, string vendor, double height = 6)
    {
        fraction = Math.Clamp(double.IsNaN(fraction) ? 0 : fraction, 0, 1);
        var g = new Grid { Height = height };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(Math.Max(fraction, 0.0001), GridUnitType.Star) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(Math.Max(1 - fraction, 0.0001), GridUnitType.Star) });
        var track = new Border { Style = Ui.S("BarTrack") };
        Grid.SetColumnSpan(track, 2);
        g.Children.Add(track);
        if (fraction > 0)
        {
            g.Children.Add(new Rectangle { Style = Ui.S(Ui.VendorStripeKey(vendor)), RadiusX = height / 2, RadiusY = height / 2 });
        }
        return g;
    }

    internal static ComboBox Picker(string label, IEnumerable<(string Label, string Value)> options, string value)
    {
        var picker = new ComboBox();
        AutomationProperties.SetName(picker, label);
        foreach (var (text, tag) in options)
        {
            var item = new ComboBoxItem { Content = text, Tag = tag };
            picker.Items.Add(item);
            if (tag == value) picker.SelectedItem = item;
        }
        if (picker.SelectedIndex < 0 && picker.Items.Count > 0) picker.SelectedIndex = 0;
        return picker;
    }

    internal static string Selected(ComboBox box) => (box.SelectedItem as ComboBoxItem)?.Tag as string ?? "";
    internal static string AgentLabel(string vendor) => Agents.FirstOrDefault(a => a.Value == vendor).Label ?? vendor;
    private static DateTimeOffset LocalTime(long at) => DateTimeOffset.FromUnixTimeMilliseconds(at).ToLocalTime();
    private static string? SessionLabel(string session) => string.IsNullOrEmpty(session) ? null : $"会话 {session[..Math.Min(session.Length, 8)]}";

    internal static string QuotaDuration(int min) =>
        min <= 0 ? "窗口" : min >= 1440 ? $"{min / 1440.0:0.#}\u00A0天" : min >= 60 ? $"{min / 60.0:0.#}\u00A0小时" : $"{min}\u00A0分钟";

    internal static string QuotaWindowShort(QuotaWindow w)
    {
        var dur = w.Minutes > 0 ? QuotaDuration(w.Minutes) : "";
        var lbl = w.Label switch
        {
            "Five-hour limit" => "5\u00A0小时窗口",
            "Weekly limit" => "每周窗口",
            "Sonnet weekly limit" => "Sonnet 每周",
            "Opus weekly limit" => "Opus 每周",
            "Fable weekly limit" => "Fable 每周",
            // Codex 的窗口没有自己的名字，只有时长
            "Codex" when dur != "" => $"{dur}窗口",
            // “Gemini Models”只留“Gemini”，窄窗口里后面的重置时间才放得下；全名在悬停提示里
            _ => w.Label.EndsWith(" models", StringComparison.OrdinalIgnoreCase) ? w.Label[..^7] : w.Label,
        };
        if (string.IsNullOrEmpty(dur) || lbl.Contains(dur, StringComparison.Ordinal)) return lbl;
        return Ui.Meta(lbl, dur);
    }
}
