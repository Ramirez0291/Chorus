using Chorus.Desktop.Models;
using Chorus.Desktop.Services;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Windows.Storage.Pickers;
using Windows.System;
using WinRT.Interop;

namespace Chorus.Desktop.Pages;

// 集中本地记忆管理中心：今天（事后账单）· 全部记忆（中日英 FTS5 检索与详情审阅）· 整理建议 · 浅层快照（2000 字）· 统计与一键导入。
internal sealed class MemoryPage : PageBase
{
    private string _subTab = "all"; // "today" | "all" | "tidy" | "shallow" | "stats"
    private string _query = "";
    private string _zone = "all";
    private string _type = "all";
    private string _status = "active_disputed";
    private string _project = "all";
    private string? _selectedId;
    private MemoryOverviewView? _data;
    private MemoryTidyView? _tidy;

    private readonly InfoBar _banner = new() { IsOpen = false, IsClosable = true, Margin = new Thickness(0, 0, 0, 4) };
    private readonly StackPanel _subTabBar = new() { Orientation = Orientation.Horizontal, Spacing = 4 };
    private readonly TextBox _searchBox = new()
    {
        PlaceholderText = "全文检索记忆（支持中日英双字词，如 楽天 / 采购 / pricing）…",
        MinWidth = 240,
        HorizontalAlignment = HorizontalAlignment.Stretch,
    };
    private readonly DispatcherTimer _searchDebounce = new() { Interval = TimeSpan.FromMilliseconds(220) };
    private bool _suppressFilters;

    public MemoryPage()
    {
        _searchBox.TextChanged += (_, _) =>
        {
            if (_suppressFilters) return;
            _query = _searchBox.Text.Trim();
            _searchDebounce.Stop();
            _searchDebounce.Start();
        };
        _searchBox.KeyDown += (_, e) =>
        {
            if (e.Key == VirtualKey.Enter)
            {
                _searchDebounce.Stop();
                _ = Refresh(force: true);
            }
        };
        _searchDebounce.Tick += (_, _) =>
        {
            _searchDebounce.Stop();
            _ = Refresh(force: true);
        };
        Unloaded += (_, _) => _searchDebounce.Stop();

        var addBtn = new Button
        {
            Style = Ui.S("AccentButtonStyle"),
            Content = Ui.H(6, Ui.Icon("\uE710", null, 12), new TextBlock { Text = "新建记忆", FontSize = 12 }),
            Padding = new Thickness(12, 5, 12, 5),
        };
        addBtn.Click += async (_, _) => await OpenMemoryEditorDialogAsync(null);

        var openDirBtn = new Button
        {
            Style = Ui.S("ToolButtonStyle"),
            Content = Ui.Icon("\uE8B7", "IconSecondary", 14),
        };
        ToolTipService.SetToolTip(openDirBtn, "在资源管理器中打开本地记忆目录");
        openDirBtn.Click += (_, _) =>
        {
            if (!string.IsNullOrEmpty(_data?.MemoryDir)) Terminal.OpenFolder(_data.MemoryDir);
        };

        HeaderLeft.Children.Add(_subTabBar);
        HeaderRight.Children.Add(openDirBtn);
        HeaderRight.Children.Add(addBtn);
        UpdateHeaderVisibility();
    }

    private void RebuildSubTabs()
    {
        _subTabBar.Children.Clear();
        var todayN = _data?.Stats.TodayCount ?? 0;
        var totalN = _data?.Stats.Total ?? 0;
        var tidyN = _tidy?.Pairs.Count ?? 0;
        var tabs = new[]
        {
            ("all", $"全部记忆 ({totalN})"),
            ("today", todayN > 0 ? $"今天 (+{todayN})" : "今天"),
            ("tidy", tidyN > 0 ? $"整理建议 ({tidyN})" : "整理建议"),
            ("shallow", "浅层快照"),
            ("stats", "统计与导入"),
        };
        foreach (var (key, label) in tabs)
        {
            var b = new Button
            {
                Content = label,
                Style = Ui.S(_subTab == key ? "TabButtonSelectedStyle" : "TabButtonStyle"),
                Padding = new Thickness(10, 5, 10, 5),
            };
            b.Click += (_, _) =>
            {
                if (_subTab == key) return;
                _subTab = key;
                _ = Refresh(force: true);
            };
            _subTabBar.Children.Add(b);
        }
    }

    protected override async Task Load()
    {
        object filterParams = _subTab == "today"
            ? new { todayOnly = true, query = _query, zone = _zone, type = _type, project = _project }
            : new
            {
                query = _query,
                zone = _zone,
                type = _type,
                project = _project,
                status = _status == "active_disputed" ? "all" : _status,
                includeSuperseded = _status is "superseded" or "all",
            };

        var data = await Svc.Call<MemoryOverviewView>("memoryOverview", filterParams);
        _data = data;
        // 两两比较，条目多了要算一会儿：打开这一页、改过记忆之后算一次，停在「整理建议」时才跟着刷新
        if (_tidy is null || _subTab == "tidy") _tidy = await Svc.Call<MemoryTidyView>("memoryTidy");

        // active_disputed 模式下在前端再滤掉 superseded（默认隐藏已失效，保持清爽）
        var visibleItems = (_subTab == "today" ? data.Today : data.Items)
            .Where(m => _subTab == "today" || _status != "active_disputed" || m.Status != "superseded")
            .ToList();

        if (_selectedId is null || !visibleItems.Any(m => m.Id == _selectedId))
        {
            _selectedId = visibleItems.FirstOrDefault()?.Id;
        }

        RebuildSubTabs();
        if (_searchBox.Parent is Panel sp) sp.Children.Remove(_searchBox);
        if (_banner.Parent is Panel bp) bp.Children.Remove(_banner);
        Begin();
        Add(_banner);

        // 顶部数字概览条
        var s = data.Stats;
        Add(Ui.StatStrip(
            ("有效记忆", s.Active.ToString(), $"总计 {s.Total} 条 · 有争议 {s.Disputed} · 已失效 {s.Superseded}", Tone.Success),
            ("今日新增", s.TodayCount > 0 ? $"+{s.TodayCount}" : "0", "今天新记下的条目，可随时审阅修正", s.TodayCount > 0 ? Tone.Accent : null),
            ("工作 / 私人", $"{s.WorkCount} / {s.PrivateCount}", "私人区物理隔离，永不自动注入代码派遣", null),
            ("浅层快照", $"{s.ShallowChars}/{s.ShallowLimit}", "所有 Agent 每次会话自动看到的摘要（硬上限 2000 字）", s.ShallowChars > 1800 ? Tone.Caution : null),
            ("漏记反馈", s.MissedTotal.ToString(), "用户说“该记没记”时记录的改进指标", s.MissedTotal > 0 ? Tone.Caution : null)));

        switch (_subTab)
        {
            case "tidy":
                RenderTidyView(_tidy);
                break;
            case "shallow":
                RenderShallowView(data);
                break;
            case "stats":
                RenderStatsAndImportView(data);
                break;
            default:
                RenderBrowserView(data, visibleItems);
                break;
        }
    }

    // ==================== 全部记忆 / 今天 ====================

    private void RenderBrowserView(MemoryOverviewView data, List<MemoryItemView> items)
    {
        // 搜索 + 筛选条
        _suppressFilters = true;
        try
        {
            if (_searchBox.Text != _query) _searchBox.Text = _query;
        }
        finally { _suppressFilters = false; }

        var zoneBox = MakeFilterCombo(
            [("all", "全部分区"), ("work", "工作区"), ("private", "私人区")],
            _zone,
            v => { _zone = v; _ = Refresh(force: true); });

        var typeBox = MakeFilterCombo(
            [("all", "全部类型"), ("decision", "决定"), ("pitfall", "踩坑"), ("practice", "做法"), ("preference", "偏好"), ("fact", "事实")],
            _type,
            v => { _type = v; _ = Refresh(force: true); });

        var statusBox = MakeFilterCombo(
            [("active_disputed", "有效与争议"), ("active", "仅有效"), ("disputed", "有争议"), ("superseded", "已失效"), ("all", "全部状态")],
            _status,
            v => { _status = v; _ = Refresh(force: true); });

        var projChoices = new List<(string Value, string Label)> { ("all", "全部项目") };
        projChoices.AddRange(data.Projects.Select(p => (p, p)));
        var projBox = MakeFilterCombo(projChoices, _project, v => { _project = v; _ = Refresh(force: true); });

        var filters = new Grid { ColumnSpacing = 8, RowSpacing = 8, Margin = new Thickness(0, 6, 0, 2) };
        filters.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        filters.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        filters.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        filters.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        filters.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        filters.Children.Add(_searchBox);
        Grid.SetColumn(zoneBox, 1); filters.Children.Add(zoneBox);
        Grid.SetColumn(typeBox, 2); filters.Children.Add(typeBox);
        Grid.SetColumn(statusBox, 3); filters.Children.Add(statusBox);
        Grid.SetColumn(projBox, 4); filters.Children.Add(projBox);
        Add(filters);

        if (items.Count == 0)
        {
            var emptyTitle = _subTab == "today"
                ? "今天还没有新增记忆"
                : string.IsNullOrEmpty(_query) ? "当前筛选条件下没有记忆条目" : $"没有找到包含「{_query}」的记忆";
            var emptySub = _subTab == "today"
                ? "在 Claude Code / Codex / Antigravity 里工作时，Agent 遇到重要决定或踩坑会主动记下并出现在这里；也可以点右上角「新建记忆」手动录入。"
                : "可以放宽筛选条件、新建一条记忆，或在「统计与导入」页从已有 mem0sys / v0 库一键导入。";
            Add(Ui.Empty("\uE82D", emptyTitle, emptySub));
            return;
        }

        // 左列表 + 右详情双栏布局
        var split = new Grid { ColumnSpacing = 12, Margin = new Thickness(0, 4, 0, 0) };
        split.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1.15, GridUnitType.Star) });
        split.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        var listRows = new List<UIElement>();
        foreach (var item in items)
        {
            var isSelected = item.Id == _selectedId;
            listRows.Add(MemoryListRow(item, isSelected));
        }
        var listCard = Ui.Group(listRows);
        listCard.VerticalAlignment = VerticalAlignment.Top;
        split.Children.Add(listCard);

        var selected = items.FirstOrDefault(m => m.Id == _selectedId) ?? items[0];
        var detailCard = RenderMemoryDetailCard(selected);
        detailCard.VerticalAlignment = VerticalAlignment.Top;
        Grid.SetColumn(detailCard, 1);
        split.Children.Add(detailCard);

        Add(split);
    }

    private FrameworkElement MemoryListRow(MemoryItemView m, bool selected)
    {
        var badges = Ui.H(6,
            Ui.Badge(Fmt.MemoryZone(m.Zone), m.Zone == "private" ? Tone.Caution : Tone.Accent),
            Ui.Badge(Fmt.MemoryType(m.Type), Tone.Neutral),
            m.Status != "active" ? Ui.Badge(Fmt.MemoryStatus(m.Status), Fmt.MemoryStatusTone(m.Status)) : null,
            !string.IsNullOrEmpty(m.Project) ? Ui.Caption($"#{m.Project}", wrap: false) : null);

        var trustTone = m.TrustScore >= 95 ? Tone.Success : m.TrustScore >= 70 ? Tone.Accent : Tone.Neutral;
        var rightTop = Ui.H(6, Ui.Badge($"信任 {m.TrustScore}", trustTone));

        var meta = Ui.Caption(Ui.Meta(
            Fmt.EvidenceLevel(m.EvidenceLevel),
            $"来源 {Fmt.Vendor(m.SourceAgent)}",
            Fmt.Relative(m.CreatedAt)), wrap: false);

        var inner = Ui.V(5,
            Ui.Split(badges, rightTop, 8),
            Ui.Text(m.Summary, "BodyStrongTextBlockStyle", wrap: true, maxLines: 2),
            meta);

        var btn = new Button
        {
            Style = Ui.S("ListRowButtonStyle"),
            Content = inner,
        };
        if (selected)
        {
            btn.Background = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["SelectedSurfaceBrush"];
        }
        btn.Click += (_, _) =>
        {
            _selectedId = m.Id;
            _ = Refresh(force: true);
        };
        return btn;
    }

    private FrameworkElement RenderMemoryDetailCard(MemoryItemView m)
    {
        var body = Ui.V(10);

        // 标题与徽标
        var tagsBar = Ui.H(6,
            Ui.Badge(Fmt.MemoryZone(m.Zone), m.Zone == "private" ? Tone.Caution : Tone.Accent),
            Ui.Badge(Fmt.MemoryType(m.Type), Tone.Neutral),
            Ui.Badge(Fmt.MemoryStatus(m.Status), Fmt.MemoryStatusTone(m.Status)),
            Ui.Badge($"信任分 {m.TrustScore}", m.TrustScore >= 95 ? Tone.Success : Tone.Accent));

        body.Children.Add(tagsBar);
        body.Children.Add(Ui.Text(m.Summary, "SubtitleTextBlockStyle", wrap: true, select: true));

        // 快捷操作按钮组
        var actionPanel = Ui.H(6);
        if (m.EvidenceLevel != "user_confirmed")
        {
            var confirmBtn = new Button
            {
                Style = Ui.S("AccentButtonStyle"),
                Content = Ui.H(5, Ui.Icon("\uE73E", null, 12), new TextBlock { Text = "本人确认", FontSize = 12 }),
                Padding = new Thickness(10, 4, 10, 4),
            };
            ToolTipService.SetToolTip(confirmBtn, "升级为「本人确认」（信任基础分 100），Agent 无权将其标为失效");
            confirmBtn.Click += async (_, _) => await RunActionAsync("memoryConfirm", new { id = m.Id }, "已标记为本人确认（信任基础分 100）");
            actionPanel.Children.Add(confirmBtn);
        }

        var editBtn = new Button { Content = "编辑", Padding = new Thickness(10, 4, 10, 4), FontSize = 12 };
        editBtn.Click += async (_, _) => await OpenMemoryEditorDialogAsync(m);
        actionPanel.Children.Add(editBtn);

        var targetZone = m.Zone == "work" ? "private" : "work";
        var moveBtn = new Button { Content = m.Zone == "work" ? "移至私人区" : "移至工作区", Padding = new Thickness(10, 4, 10, 4), FontSize = 12 };
        moveBtn.Click += async (_, _) => await RunActionAsync("memoryMoveZone", new { id = m.Id, zone = targetZone }, $"已移动到{Fmt.MemoryZone(targetZone)}");
        actionPanel.Children.Add(moveBtn);

        if (m.Status == "active")
        {
            var depBtn = new Button { Content = "标为失效", Padding = new Thickness(10, 4, 10, 4), FontSize = 12 };
            depBtn.Click += async (_, _) => await RunActionAsync("memoryDeprecate", new { id = m.Id, reason = "桌面端手动标为失效" }, "已标为失效（原文件保留）");
            actionPanel.Children.Add(depBtn);
        }
        else
        {
            var restoreBtn = new Button { Content = "恢复有效", Padding = new Thickness(10, 4, 10, 4), FontSize = 12 };
            restoreBtn.Click += async (_, _) => await RunActionAsync("memoryRestore", new { id = m.Id }, "已恢复为有效记忆");
            actionPanel.Children.Add(restoreBtn);
        }

        var delBtn = new Button { Content = "删除", Padding = new Thickness(10, 4, 10, 4), FontSize = 12 };
        delBtn.Click += async (_, _) => await ConfirmDeleteMemoryAsync(m);
        actionPanel.Children.Add(delBtn);

        body.Children.Add(actionPanel);

        // 正文
        body.Children.Add(Ui.Text("记忆内容", "CaptionSecondary"));
        body.Children.Add(Ui.Card(Ui.Text(m.Content, null, wrap: true, select: true), new Thickness(12, 10, 12, 10)));

        // 证据摘录
        if (!string.IsNullOrWhiteSpace(m.EvidenceExcerpt))
        {
            body.Children.Add(Ui.Text("证据摘录（溯源依据）", "CaptionSecondary"));
            body.Children.Add(Ui.Code(m.EvidenceExcerpt));
        }

        if (m.Status == "superseded" && (!string.IsNullOrEmpty(m.SupersededAt) || !string.IsNullOrEmpty(m.SupersededReason)))
        {
            body.Children.Add(new InfoBar
            {
                Severity = InfoBarSeverity.Informational,
                Title = $"已于 {m.SupersededAt ?? "未知日期"} 失效",
                Message = string.IsNullOrEmpty(m.SupersededReason) ? "保留历史档案，默认不参与浅层快照与常规检索。" : m.SupersededReason,
                IsOpen = true,
                IsClosable = false,
            });
        }

        // 元信息表
        var pairs = new List<(string, string)>
        {
            ("条目 ID", m.Id),
            ("证据等级", $"{Fmt.EvidenceLevel(m.EvidenceLevel)}（独立确认 {m.Confirmations} 次）"),
            ("所属项目", string.IsNullOrEmpty(m.Project) ? "通用" : m.Project),
            ("标签", m.Tags.Count > 0 ? string.Join(", ", m.Tags) : "无"),
            ("来源 / 作者", $"{Fmt.Vendor(m.SourceAgent)} · {m.Author}"),
            ("生效 / 创建", $"{m.EffectiveFrom} · {Fmt.Clock(m.CreatedAt)}"),
        };
        if (!string.IsNullOrEmpty(m.FilePath)) pairs.Add(("源文件", m.FilePath!));
        body.Children.Add(Ui.KeyValues(pairs, 84));

        return Ui.Card(body, new Thickness(16, 14, 16, 14));
    }

    // ==================== 整理建议 ====================

    private void RenderTidyView(MemoryTidyView t)
    {
        Add(Ui.SectionHeader(
            "整理建议",
            t.FinishedAt is null ? "还没整理过" : $"最近一次整理 {Fmt.Relative(t.FinishedAt)}，合并了 {t.Merged} 条一字不差的"));
        if (t.Trouble is not null)
        {
            Add(new InfoBar { Severity = InfoBarSeverity.Warning, Title = "有一步没做成", Message = t.Trouble, IsOpen = true, IsClosable = false });
        }
        if (t.Pairs.Count == 0)
        {
            Add(Ui.Empty("\uE73E", "没有要你拿主意的", "每天第一次开工时整理一遍：一字不差的自动合并，说法相反的和可能重复的列在这里，等你来定。"));
            return;
        }
        foreach (var p in t.Pairs) Add(TidyPairCard(p));
    }

    private FrameworkElement TidyPairCard(TidyPairView p)
    {
        var ids = p.Items.Select(m => m.Id).ToList();
        var bothBtn = new Button { Content = "都留着", Padding = new Thickness(10, 4, 10, 4), FontSize = 12 };
        ToolTipService.SetToolTip(bothBtn, "两条都有用，以后不再提这一对");
        bothBtn.Click += async (_, _) => await RunActionAsync("memorySettle", new { ids }, "两条都留着，以后不再提");

        var sides = new Grid { ColumnSpacing = 10 };
        foreach (var m in p.Items)
        {
            sides.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var side = TidySide(m, ids);
            Grid.SetColumn(side, sides.Children.Count);
            sides.Children.Add(side);
        }

        var kind = p.Kind == "conflict" ? Ui.Badge("说法相反", Tone.Caution) : Ui.Badge("可能重复", Tone.Accent);
        return Ui.Card(Ui.V(10, Ui.Split(kind, bothBtn), Ui.Text(p.Why), sides), new Thickness(14, 12, 14, 12));
    }

    private FrameworkElement TidySide(TidyItemView m, List<string> ids)
    {
        var keepBtn = new Button { Content = "留这条", Padding = new Thickness(10, 4, 10, 4), FontSize = 12 };
        ToolTipService.SetToolTip(keepBtn, "另一条标为失效，原文件保留");
        keepBtn.Click += async (_, _) => await RunActionAsync("memorySettle", new { ids, keep = m.Id }, "留下了这条，另一条已标失效（原文件保留）");

        var meta = Ui.Meta(
            Fmt.EvidenceLevel(m.EvidenceLevel),
            $"确认 {m.Confirmations} 次",
            string.IsNullOrEmpty(m.Project) ? "通用" : m.Project,
            m.Zone == "private" ? Fmt.MemoryZone(m.Zone) : null,
            Fmt.Relative(m.CreatedAt));
        return Ui.Card(Ui.V(8,
            Ui.Strong(m.Summary),
            m.Content.Trim() != m.Summary.Trim() ? Ui.Text(m.Content, "SecondaryText", select: true, maxLines: 8) : null,
            Ui.Caption(meta),
            keepBtn), new Thickness(12, 10, 12, 10));
    }

    // ==================== 浅层快照 ====================

    private void RenderShallowView(MemoryOverviewView data)
    {
        var refreshBtn = new Button { Content = "重新生成快照" };
        refreshBtn.Click += async (_, _) => await RunActionAsync("memoryRefreshShallow", new { }, "已重算浅层记忆快照并按配置同步");

        var copyBtn = Ui.CopyButton(data.Shallow, "一键复制给网页端 AI");
        var right = Ui.H(8, refreshBtn, copyBtn);

        Add(Ui.SectionHeader(
            "浅层记忆快照（shallow.md）",
            $"当前 {data.Stats.ShallowChars} / {data.Stats.ShallowLimit} 字符 · 自动同步到各 CLI Agent 指令块",
            right));

        var ratio = data.Stats.ShallowLimit > 0 ? (double)data.Stats.ShallowChars / data.Stats.ShallowLimit : 0;
        var barTone = ratio >= 0.9 ? Tone.Critical : ratio >= 0.75 ? Tone.Caution : Tone.Accent;
        Add(Ui.Card(Ui.V(10,
            Ui.Bar(ratio, barTone, 7),
            Ui.Caption("仅包含工作区与私人区中非外部（external）的有效记忆，并强制包裹在 <chorus-memory> 非指令数据边界内，防提示词注入。"),
            Ui.Code(data.Shallow)), new Thickness(16, 14, 16, 14)));
    }

    // ==================== 统计与一键导入 ====================

    private void RenderStatsAndImportView(MemoryOverviewView data)
    {
        var s = data.Stats;

        // 1. 导入与索引维护
        var rebuildBtn = new Button { Content = "全量重建检索索引" };
        rebuildBtn.Click += async (_, _) =>
        {
            try
            {
                var r = await Svc.Call<RebuildIndexResult>("memoryRebuildIndex");
                ShowBanner(InfoBarSeverity.Success, "索引重建完成", $"已从 Markdown 权威源文件重新索引 {r.Indexed} 条记忆。");
                await Refresh(force: true);
            }
            catch (Exception ex) { ShowErrorBanner("重建索引失败", ex); }
        };

        var importDryBtn = new Button { Content = "选择目录并预演导入…" };
        importDryBtn.Click += async (_, _) => await PickAndImportAsync(dryRun: true);

        var importRunBtn = new Button { Content = "从 mem0sys / v0 导入…", Style = Ui.S("AccentButtonStyle") };
        importRunBtn.Click += async (_, _) => await PickAndImportAsync(dryRun: false);

        Add(Ui.SectionHeader("迁移与索引维护", "支持从独立 mem0sys（~/.mem0sys）或旧版 v0（E:\\memory）单向安全导入"));
        Add(Ui.Group(
            Ui.Row(Ui.Split(
                Ui.V(2, Ui.Strong("导入已有本地记忆与人格"), Ui.Caption("自动识别 mem0sys / v0 目录结构，导入全程执行 12 条密钥正则扫描，绝不修改原目录。")),
                Ui.H(8, importDryBtn, importRunBtn), 16)),
            Ui.Row(Ui.Split(
                Ui.V(2, Ui.Strong("SQLite FTS5 中日英检索索引"), Ui.Caption($"索引只是可删除重建的缓存；当前目录：{data.MemoryDir}")),
                rebuildBtn, 16))));

        // 2. 项目与来源分布
        var distGrid = new Grid { ColumnSpacing = 12, Margin = new Thickness(0, 6, 0, 0) };
        distGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        distGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        var projRows = s.ByProject.Take(10).Select(p =>
            Ui.Row(Ui.Split(Ui.Strong(p.Project, wrap: false), Ui.Badge($"{p.Count} 条", Tone.Neutral)))).ToList();
        var projSection = Ui.V(4,
            Ui.SectionHeader("按项目分布", $"{s.ByProject.Count} 个项目"),
            projRows.Count > 0 ? Ui.Group(projRows) : Ui.Empty("\uE8F1", "暂无项目记忆"));
        distGrid.Children.Add(projSection);

        var agentRows = s.ByAgent.Take(10).Select(a =>
            Ui.Row(Ui.Split(Ui.Strong(Fmt.Vendor(a.Agent), wrap: false), Ui.Badge($"{a.Count} 条", Tone.Accent)))).ToList();
        var agentSection = Ui.V(4,
            Ui.SectionHeader("按来源 Agent 分布"),
            agentRows.Count > 0 ? Ui.Group(agentRows) : Ui.Empty("\uE77B", "暂无来源记录"));
        Grid.SetColumn(agentSection, 1);
        distGrid.Children.Add(agentSection);
        Add(distGrid);

        // 3. 高频检索与漏记反馈
        var feedbackGrid = new Grid { ColumnSpacing = 12, Margin = new Thickness(0, 6, 0, 0) };
        feedbackGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        feedbackGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        var readRows = s.TopReads.Select(r =>
            Ui.Row(Ui.Split(
                Ui.V(2, Ui.Text(r.Summary, "BodyStrongTextBlockStyle", maxLines: 1), Ui.Caption(string.IsNullOrEmpty(r.Project) ? r.Id : $"{r.Project} · {r.Id}")),
                Ui.Badge($"命中 {r.Reads} 次", Tone.Success)))).ToList();
        var readSection = Ui.V(4,
            Ui.SectionHeader("最常被检索的记忆", "来自 memory_search 命中日志"),
            readRows.Count > 0 ? Ui.Group(readRows) : Ui.Empty("\uE721", "暂无检索命中记录", "各 Agent 调用 memory_search 后会自动累计到这里。"));
        feedbackGrid.Children.Add(readSection);

        var missedRows = s.RecentMissed.Select(ev =>
            Ui.Row(Ui.V(3,
                Ui.Split(Ui.Strong(ev.Topic), Ui.Caption(Ui.Meta(Fmt.Vendor(ev.Agent), Fmt.Relative(ev.Timestamp)), wrap: false)),
                !string.IsNullOrEmpty(ev.Reason) ? Ui.Caption(ev.Reason) : null))).ToList();
        var missedSection = Ui.V(4,
            Ui.SectionHeader("「该记没记」漏记反馈", $"累计 {s.MissedTotal} 次"),
            missedRows.Count > 0 ? Ui.Group(missedRows) : Ui.Empty("\uE73E", "暂无漏记事件", "当你在对话里指出「这个该记没记」时，Agent 会通过 memory_missed 记到这里。"));
        Grid.SetColumn(missedSection, 1);
        feedbackGrid.Children.Add(missedSection);
        Add(feedbackGrid);
    }

    // ==================== 对话框与动作 ====================

    private async Task OpenMemoryEditorDialogAsync(MemoryItemView? existing)
    {
        var window = App.Instance.Window;
        if (window is null) return;

        var summaryBox = new TextBox { Header = "一句话摘要（供浅层快照与列表预览）", PlaceholderText = "例如：SQP 分析各品牌结果冲突时必须按品牌分开下结论", Text = existing?.Summary ?? "" };
        var contentBox = new TextBox { Header = "详细内容", PlaceholderText = "写清适用场景、原因与结论（自动拦截 API Key / 密码等凭据）…", AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MinHeight = 96, Text = existing?.Content ?? "" };
        var evidenceBox = new TextBox { Header = "证据摘录（可选）", PlaceholderText = "例如：用户原话摘录或会议结论…", AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MinHeight = 52, Text = existing?.EvidenceExcerpt ?? "" };
        var projectBox = new TextBox { Header = "所属项目（可选）", PlaceholderText = "例如：chorus / shop / customjapan", Text = existing?.Project ?? "" };
        var tagsBox = new TextBox { Header = "标签（逗号分隔，可选）", PlaceholderText = "例如：architecture, sqlite, ux", Text = existing is not null ? string.Join(", ", existing.Tags) : "" };

        var zoneBox = MakeSimpleCombo([("work", "工作区（可注入任务交接包）"), ("private", "私人区（严格本机隔离）")], existing?.Zone ?? "work");
        zoneBox.Header = "所在分区";
        zoneBox.HorizontalAlignment = HorizontalAlignment.Stretch;

        var typeBox = MakeSimpleCombo([("decision", "决定"), ("pitfall", "踩坑"), ("practice", "做法"), ("preference", "偏好"), ("fact", "事实")], existing?.Type ?? "decision");
        typeBox.Header = "记忆类型";
        typeBox.HorizontalAlignment = HorizontalAlignment.Stretch;

        var rowGrid = new Grid { ColumnSpacing = 10 };
        rowGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        rowGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        rowGrid.Children.Add(zoneBox);
        Grid.SetColumn(typeBox, 1);
        rowGrid.Children.Add(typeBox);

        var metaGrid = new Grid { ColumnSpacing = 10 };
        metaGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        metaGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        metaGrid.Children.Add(projectBox);
        Grid.SetColumn(tagsBox, 1);
        metaGrid.Children.Add(tagsBox);

        var panel = Ui.V(10, summaryBox, rowGrid, contentBox, metaGrid, evidenceBox);
        panel.MinWidth = 480;

        var dialog = new ContentDialog
        {
            Title = existing is null ? "新建本地记忆" : "编辑记忆条目",
            Content = new ScrollViewer { Content = panel, MaxHeight = 520 },
            PrimaryButtonText = existing is null ? "保存记忆" : "保存修改",
            CloseButtonText = "取消",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = window.Content.XamlRoot,
            RequestedTheme = ((FrameworkElement)window.Content).ActualTheme,
        };

        var result = await dialog.ShowAsync();
        if (result != ContentDialogResult.Primary) return;

        var summary = summaryBox.Text.Trim();
        if (string.IsNullOrEmpty(summary))
        {
            ShowBanner(InfoBarSeverity.Warning, "摘要不能为空", "请至少填写一句话摘要。");
            return;
        }
        var content = contentBox.Text.Trim();
        if (string.IsNullOrEmpty(content)) content = summary;
        var tags = tagsBox.Text.Split([',', '，'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var zone = (zoneBox.SelectedItem as ComboBoxItem)?.Tag as string ?? "work";
        var type = (typeBox.SelectedItem as ComboBoxItem)?.Tag as string ?? "decision";

        _tidy = null;
        try
        {
            if (existing is null)
            {
                var created = await Svc.Call<MemoryItemView>("memoryCreate", new
                {
                    summary,
                    content,
                    type,
                    zone,
                    project = projectBox.Text.Trim(),
                    tags,
                    evidenceExcerpt = evidenceBox.Text.Trim(),
                });
                _selectedId = created.Id;
                ShowBanner(InfoBarSeverity.Success, "已写入新记忆", $"[{created.Id}] {created.Summary}");
            }
            else
            {
                var updated = await Svc.Call<MemoryItemView>("memoryUpdate", new
                {
                    id = existing.Id,
                    summary,
                    content,
                    type,
                    zone,
                    project = projectBox.Text.Trim(),
                    tags,
                    evidenceExcerpt = evidenceBox.Text.Trim(),
                });
                _selectedId = updated.Id;
                ShowBanner(InfoBarSeverity.Success, "已保存修改", $"[{updated.Id}] {updated.Summary}");
            }
            await Refresh(force: true);
        }
        catch (Exception ex)
        {
            ShowErrorBanner("写入被拒绝", ex);
        }
    }

    private async Task ConfirmDeleteMemoryAsync(MemoryItemView m)
    {
        var window = App.Instance.Window;
        if (window is null) return;
        var dialog = new ContentDialog
        {
            Title = "确认删除这条记忆？",
            Content = Ui.V(6,
                Ui.Strong(m.Summary),
                Ui.Caption("物理删除不可撤销；如果只是内容过时，更推荐使用「标为失效」保留历史记录。")),
            PrimaryButtonText = "确认删除",
            CloseButtonText = "取消",
            XamlRoot = window.Content.XamlRoot,
            RequestedTheme = ((FrameworkElement)window.Content).ActualTheme,
        };
        if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;
        await RunActionAsync("memoryDelete", new { id = m.Id }, $"已删除记忆 {m.Id}");
    }

    private async Task PickAndImportAsync(bool dryRun)
    {
        var picker = new FolderPicker { SuggestedStartLocation = PickerLocationId.ComputerFolder };
        picker.FileTypeFilter.Add("*");
        InitializeWithWindow.Initialize(picker, App.Instance.Window!.Hwnd);
        var folder = await picker.PickSingleFolderAsync();
        if (folder is null) return;

        try
        {
            var r = await Svc.Call<ImportMemoryReportView>("memoryImport", new { sourceDir = folder.Path, sourceKind = "auto", dryRun });
            var prefix = dryRun ? "导入预演完成（未写入）" : "导入完成";
            var msg = $"识别格式：{r.DetectedKind} · 记忆 {r.ImportedCount} 条（重复跳过 {r.SkippedDuplicates.Count}，密钥拦截 {r.SkippedSecrets.Count}）· 人格 {r.ImportedPersonas.Count} 个 · 规则 {r.ImportedRules.Count} 条";
            ShowBanner(r.SkippedSecrets.Count > 0 ? InfoBarSeverity.Warning : InfoBarSeverity.Success, prefix, msg);
            if (dryRun) return;
            _tidy = null;
            await Refresh(force: true);
        }
        catch (Exception ex)
        {
            ShowErrorBanner("导入失败", ex);
        }
    }

    private async Task RunActionAsync(string method, object payload, string successTitle)
    {
        try
        {
            await Svc.Call<object>(method, payload);
            _tidy = null;
            ShowBanner(InfoBarSeverity.Success, successTitle, "");
            await Refresh(force: true);
        }
        catch (Exception ex)
        {
            ShowErrorBanner("操作失败", ex);
        }
    }

    private void ShowBanner(InfoBarSeverity sev, string title, string message)
    {
        _banner.Severity = sev;
        _banner.Title = title;
        _banner.Message = message;
        _banner.IsOpen = true;
    }

    private void ShowErrorBanner(string title, Exception ex) =>
        ShowBanner(InfoBarSeverity.Error, title, ex is BridgeException be ? be.Error.Message : ex.Message);

    private ComboBox MakeFilterCombo(IEnumerable<(string Value, string Label)> options, string selectedValue, Action<string> onChange)
    {
        var box = MakeSimpleCombo(options, selectedValue);
        box.MinWidth = 108;
        box.SelectionChanged += (_, _) =>
        {
            if (_suppressFilters) return;
            if (box.SelectedItem is ComboBoxItem it && it.Tag is string tag && tag != selectedValue)
                onChange(tag);
        };
        return box;
    }

    private static ComboBox MakeSimpleCombo(IEnumerable<(string Value, string Label)> options, string selectedValue)
    {
        var box = new ComboBox();
        foreach (var (val, label) in options)
        {
            var item = new ComboBoxItem { Content = label, Tag = val };
            box.Items.Add(item);
            if (val == selectedValue) box.SelectedItem = item;
        }
        if (box.SelectedItem is null && box.Items.Count > 0) box.SelectedIndex = 0;
        return box;
    }
}
