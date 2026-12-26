using System.Text.Json;
using Chorus.Desktop.Controls;
using Chorus.Desktop.Models;
using Chorus.Desktop.Services;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Shapes;
using Windows.Storage.Pickers;
using WinRT.Interop;

namespace Chorus.Desktop.Pages;

// 三栏工作台：左侧项目/任务/原生会话树 + 中间协作时间线与即时派活台 + 右侧硬约束/待办检查器。
// 同时打通 chorus.db 协作任务与本机 Codex / Claude Code / Antigravity 真实原生会话，不再出现「空标签页」。
internal sealed class WorkspacePage : PageBase
{
    private enum SelectionKind { Home, Task, NativeWorkspace, NativeSession }
    private enum ProjectViewMode { Overview, Flow, Changes }

    private SelectionKind _selKind = SelectionKind.Home;
    private ProjectViewMode _viewMode = ProjectViewMode.Overview;
    private string? _selId;
    private string? _explicitFlowPath;
    private int _flowDays = 1;
    private int _changeDays = 14;
    /// <summary>头一次要读完最近的会话记录，日志多的机器上会超过半分钟</summary>
    private const int FlowTimeoutMs = 120_000;
    private string _taskFilter = "open";
    private string _search = "";
    private bool _inspectorVisible = true;
    private bool _userToggledInspector;
    private double _lastWidth;
    private TextBlock? _inspectorToggleLabel;

    private OverviewView? _overview;
    private List<TaskSummaryView> _tasks = new();
    private NativeUsageReport? _native;
    private ModelRoutes? _routes;
    private TaskDetailView? _selectedTaskDetail;
    private List<MemoryItemView> _selectedTaskMemories = new();
    private FlowGraphHost? _flowControl;
    private JsonElement? _lastFlowGraph;
    private string? _flowProjectId;
    private string? _flowProjectName;
    private string? _flowQueryKey;
    private long _lastFlowRefresh;
    private string? _flowError;
    private bool _flowLoading;
    private JsonElement? _lastChanges;
    private string? _changesKey;
    private int _changesTicket;
    private bool _changesLoading;
    private bool _changesFailed;
    private string? _changesProblem;
    /// <summary>正在拉取远端的仓库</summary>
    private readonly HashSet<string> _fetching = new();
    private string? _selectedFlowNodeId;
    private FlowNodeDetail? _selectedFlowDetail;
    private readonly Dictionary<string, (string Label, string Kind)> _flowNodeIndex = new();
    private readonly Dictionary<(string Home, SelectionKind Kind, string Id), Draft> _drafts = new();
    private (string Home, SelectionKind Kind, string? Id, ProjectViewMode Mode) _renderedSelection;
    private TextBox? _composerInput;
    private TextBox? _contractInput;

    private sealed class Draft
    {
        public string Instruction { get; set; } = "";
        public string Contract { get; set; } = "";
        public string? Target { get; set; }
        public string? Mode { get; set; }
        public long? ActiveDispatchId { get; set; }
        public bool Replace { get; set; }
        public bool Dispatching { get; set; }
        public bool PostingContract { get; set; }
        public string Status { get; set; } = "";
    }

    private readonly Grid _shell = new();
    private readonly ColumnDefinition _leftCol = new() { Width = new GridLength(252) };
    private readonly ColumnDefinition _inspectorCol = new() { Width = new GridLength(276) };
    private readonly Border _inspectorBorder;
    private readonly StackPanel _sidebarList = new() { Spacing = 2 };
    private readonly Border _centerHeaderHost = new()
    {
        Style = Ui.S("StageHeader"),
        Padding = new Thickness(18, 10, 18, 8),
        Visibility = Visibility.Collapsed,
    };
    private readonly ScrollViewer _centerScroll;
    private readonly Grid _flowHost = new() { Visibility = Visibility.Collapsed };
    private readonly StackPanel _centerBody = new() { Spacing = 8 };
    private readonly StackPanel _inspectorBody = new() { Spacing = 8 };
    private readonly Border _composerHost = new()
    {
        Style = Ui.S("ComposerSurface"),
        Padding = new Thickness(18, 12, 18, 12),
    };
    private readonly TextBox _searchBox = new()
    {
        PlaceholderText = "搜索项目、会话或任务…",
        FontSize = 12,
    };
    private readonly DispatcherTimer _nativeTimer = new() { Interval = TimeSpan.FromSeconds(8) };

    public WorkspacePage()
    {
        // WorkspacePage 自己管理三栏布局，替换掉 PageBase 默认的单列 ScrollViewer
        _shell.ColumnDefinitions.Add(_leftCol);
        _shell.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        _shell.ColumnDefinitions.Add(_inspectorCol);

        // ---- 左侧栏 ----
        var leftGrid = new Grid();
        leftGrid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        leftGrid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

        _searchBox.TextChanged += (_, _) =>
        {
            _search = _searchBox.Text.Trim();
            RenderSidebar();
        };

        _searchBox.Margin = new Thickness(10, 10, 10, 8);
        leftGrid.Children.Add(_searchBox);

        var leftScroll = new ScrollViewer
        {
            Content = new Border { Padding = new Thickness(8, 0, 8, 16), Child = _sidebarList },
            HorizontalScrollMode = ScrollMode.Disabled,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
        };
        Grid.SetRow(leftScroll, 1);
        leftGrid.Children.Add(leftScroll);

        _shell.Children.Add(new Border { Style = Ui.S("SidebarSurface"), Child = leftGrid });

        // ---- 中间主工作区（3 行：固定页头 + 可切换的内容/信息流画布 + 底部派活台） ----
        var centerGrid = new Grid();
        centerGrid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        centerGrid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        centerGrid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

        centerGrid.Children.Add(_centerHeaderHost);

        _centerScroll = new ScrollViewer
        {
            Content = new Border { Padding = new Thickness(18, 14, 18, 24), Child = _centerBody },
            HorizontalScrollMode = ScrollMode.Disabled,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
        };
        var stageHost = new Grid();
        stageHost.Children.Add(_centerScroll);
        stageHost.Children.Add(_flowHost);
        Grid.SetRow(stageHost, 1);
        centerGrid.Children.Add(stageHost);

        Grid.SetRow(_composerHost, 2);
        centerGrid.Children.Add(_composerHost);

        Grid.SetColumn(centerGrid, 1);
        _shell.Children.Add(centerGrid);

        // ---- 右侧上下文检查器 ----
        var inspectorScroll = new ScrollViewer
        {
            Content = new Border { Padding = new Thickness(14, 14, 14, 24), Child = _inspectorBody },
            HorizontalScrollMode = ScrollMode.Disabled,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
        };
        _inspectorBorder = new Border { Style = Ui.S("InspectorSurface"), Child = inspectorScroll };
        Grid.SetColumn(_inspectorBorder, 2);
        _shell.Children.Add(_inspectorBorder);

        Content = _shell;

        SizeChanged += (_, e) => ApplyResponsiveLayout(e.NewSize.Width);
        _nativeTimer.Tick += (_, _) =>
        {
            if (App.Instance.Window?.AppWindow.IsVisible == true) _ = Refresh();
        };
        Loaded += (_, _) =>
        {
            ApplyResponsiveLayout(ActualWidth);
            _nativeTimer.Start();
            if (_viewMode != ProjectViewMode.Overview) _flowControl?.Resume();
        };
        Unloaded += (_, _) =>
        {
            _nativeTimer.Stop();
            _ = _flowControl?.SuspendAsync();
        };
    }

    public void OnWindowVisibilityChanged(bool visible)
    {
        if (!visible)
        {
            _ = _flowControl?.SuspendAsync();
            return;
        }
        if (_viewMode == ProjectViewMode.Overview) return;
        _flowControl?.Resume();
        RefreshCanvas(force: false);
    }

    public void DisposeFlowHost() => _flowControl?.DisposeHost();

    public Task<bool> CaptureFlowPngAsync(string filePath) =>
        _flowControl?.CapturePreviewPngAsync(filePath) ?? Task.FromResult(false);

    public bool HasRenderedCanvas => _flowControl?.HasRendered == true;

    public void OpenProjectFlow(string? repoPathOrProjectId, bool openFlow = true, int? days = null, bool changes = false)
    {
        if (days.HasValue) _flowDays = days.Value;
        _flowProjectName = null;
        _lastFlowGraph = null;
        _explicitFlowPath = repoPathOrProjectId;
        if (!string.IsNullOrWhiteSpace(repoPathOrProjectId))
        {
            _selKind = SelectionKind.NativeWorkspace;
            _selId = repoPathOrProjectId;
        }
        _viewMode = changes ? ProjectViewMode.Changes : openFlow ? ProjectViewMode.Flow : ProjectViewMode.Overview;
        _selectedFlowNodeId = null;
        _selectedFlowDetail = null;
        _ = Refresh(force: true);
    }

    private void ApplyResponsiveLayout(double width)
    {
        if (width <= 0) return;
        _lastWidth = width;
        _leftCol.Width = new GridLength(width < 980 ? 220 : width < 1180 ? 236 : 256);
        if (!_userToggledInspector)
        {
            _inspectorVisible = width >= 1100;
        }
        UpdateInspectorVisibility();
    }

    private void UpdateInspectorVisibility()
    {
        // 「改动」是一张宽表，右侧栏在这里没有内容，整块让给它
        var shown = _inspectorVisible && !(CanShowFlow() && _viewMode == ProjectViewMode.Changes);
        _inspectorCol.Width = new GridLength(shown ? 276 : 0);
        _inspectorBorder.Visibility = shown ? Visibility.Visible : Visibility.Collapsed;
        if (_inspectorToggleLabel is not null)
            _inspectorToggleLabel.Text = _inspectorVisible ? "收起侧栏" : "展开侧栏";
    }

    public void SelectTask(string taskId)
    {
        _selKind = SelectionKind.Task;
        _selId = taskId;
        _ = Refresh(force: true);
    }

    protected override async Task Load()
    {
        var overviewTask = Svc.Call<OverviewView>("overview");
        var tasksTask = Svc.Call<List<TaskSummaryView>>("tasks", new { status = _taskFilter });
        var nativeTask = Svc.Call<NativeUsageReport>("nativeUsage", new { days = 7 });
        var routesTask = Svc.Call<ModelRoutes>("modelRoutes");
        await Task.WhenAll(overviewTask, tasksTask, nativeTask, routesTask);

        _overview = overviewTask.Result;
        _tasks = tasksTask.Result;
        _native = nativeTask.Result;
        _routes = routesTask.Result;

        if (_selKind == SelectionKind.Task && !string.IsNullOrEmpty(_selId))
        {
            var taskId = _selId;
            try
            {
                var detail = await Svc.Call<TaskDetailView>("task", new { taskId });
                List<MemoryItemView> memories;
                try
                {
                    memories = await Svc.Call<List<MemoryItemView>>("taskMemories", new { taskId, limit = 4 });
                }
                catch
                {
                    memories = new();
                }
                if (_selKind != SelectionKind.Task || _selId != taskId) return;
                _selectedTaskDetail = detail;
                _selectedTaskMemories = memories;
            }
            catch
            {
                if (_selKind != SelectionKind.Task || _selId != taskId) return;
                _selectedTaskDetail = null;
                _selectedTaskMemories = new();
                _selKind = SelectionKind.Home;
                _selId = null;
            }
        }
        else
        {
            _selectedTaskDetail = null;
            _selectedTaskMemories = new();
        }

        var overview = new { _overview.Home, _overview.Attention, _overview.Running, _overview.Recent };
        var effectiveMode = CanShowFlow() ? _viewMode : ProjectViewMode.Overview;
        if (Unchanged(new { _selKind, _selId, effectiveMode, _flowDays, _taskFilter, overview, _tasks, _native, _routes, _selectedTaskDetail, _selectedTaskMemories }))
        {
            RefreshCanvas(force: false);
            return;
        }

        // 实际数据变化也会重画。若仍在原来的表单里，恢复输入焦点和选区。
        var selection = (_overview.Home, _selKind, _selId, effectiveMode);
        var focused = selection == _renderedSelection && XamlRoot is { } root
            ? FocusManager.GetFocusedElement(root) as TextBox
            : null;
        var restoreComposer = focused is not null && focused == _composerInput;
        var restoreContract = focused is not null && focused == _contractInput;
        var start = focused?.SelectionStart ?? 0;
        var length = focused?.SelectionLength ?? 0;
        _renderedSelection = selection;
        _composerInput = null;
        _contractInput = null;

        Tickers.Clear();
        RenderSidebar();
        RenderCenter();
        RenderInspector();
        _ = RefreshFlowAsync(force: true);
        _ = RefreshChangesAsync(force: false);
        var editor = restoreComposer ? _composerInput : restoreContract ? _contractInput : null;
        if (editor?.Focus(FocusState.Programmatic) == true)
        {
            start = Math.Min(start, editor.Text.Length);
            editor.Select(start, Math.Min(length, editor.Text.Length - start));
        }
    }

    private Draft DraftFor(SelectionKind kind, string id)
    {
        var key = (_overview!.Home, kind, id);
        if (!_drafts.TryGetValue(key, out var draft)) _drafts[key] = draft = new Draft();
        return draft;
    }

    // ==================== 左侧项目 / 任务 / 原生会话树 ====================

    private void RenderSidebar()
    {
        _sidebarList.Children.Clear();
        var o = _overview;
        var q = _search;

        // 1. 总览 / 需要你入口
        var attentionCount = o?.Attention.Count ?? 0;
        var homeRow = SidebarItem(
            "\uE80F",
            "协作总览",
            attentionCount > 0 ? $"{attentionCount} 项待处理" : $"{o?.Running.Count ?? 0} 个运行中",
            attentionCount > 0 ? Tone.Critical : Tone.Neutral,
            _selKind == SelectionKind.Home,
            () => Select(SelectionKind.Home, null));
        _sidebarList.Children.Add(homeRow);

        RenderProjectList(q);
        RenderTaskList(q);
    }

    private void RenderTaskList(string q)
    {
        var filterBtn = Ui.SmallLink(_taskFilter == "open" ? "看全部" : "只看进行中");
        filterBtn.Click += (_, _) =>
        {
            _taskFilter = _taskFilter == "open" ? "all" : "open";
            _ = Refresh(force: true);
        };
        _sidebarList.Children.Add(SidebarHeader($"Chorus 任务 ({_tasks.Count})", filterBtn));

        var filteredTasks = _tasks.Where(t => Matches(q, t.Title, t.Goal, t.TaskId, t.RepoPath)).ToList();
        if (filteredTasks.Count == 0 && _tasks.Count > 0)
        {
            _sidebarList.Children.Add(new Border
            {
                Padding = new Thickness(10, 6, 10, 6),
                Child = Ui.Caption("没有匹配的任务"),
            });
        }
        else
        {
            foreach (var t in filteredTasks)
            {
                var dotTone = t.CircuitOpen || t.LastDispatch?.Status == "failed" ? Tone.Critical
                    : t.Counts.PendingApprovals > 0 || t.Counts.OpenQuestions > 0 || t.Counts.Unknown > 0 ? Tone.Caution
                    : t.Counts.Running > 0 ? Tone.Accent
                    : t.Status == "done" ? Tone.Success
                    : Tone.Neutral;
                var sub = t.Counts.Running > 0
                    ? $"运行中 · {t.Counts.Dispatches} 次派遣"
                    : t.Counts.PendingApprovals > 0
                        ? $"{t.Counts.PendingApprovals} 条审批等待"
                        : t.Counts.Dispatches > 0
                            ? $"{t.Counts.Dispatches} 次派遣 · {Fmt.Relative(t.UpdatedAt)}"
                            : Fmt.Relative(t.UpdatedAt);
                _sidebarList.Children.Add(SidebarDotItem(
                    dotTone,
                    t.Title,
                    sub,
                    _selKind == SelectionKind.Task && _selId == t.TaskId,
                    () => Select(SelectionKind.Task, t.TaskId)));
            }
        }
    }

    private void RenderProjectList(string q)
    {
        var sessions = (_native?.Sessions ?? [])
            .Where(s => Matches(q, s.Workspace, s.Cwd, s.Title, s.Model, s.Vendor, s.Client))
            .ToList();
        _sidebarList.Children.Add(SidebarHeader($"项目与会话 ({sessions.Count})", null));

        if (sessions.Count == 0)
        {
            _sidebarList.Children.Add(new Border
            {
                Padding = new Thickness(10, 6, 10, 6),
                Child = Ui.Caption(_native?.Indexing == true ? "正在扫描本机 Codex / Claude / AGY 会话…" : "近 7 天暂无匹配的会话"),
            });
            return;
        }

        var groups = sessions
            .GroupBy(s => WorkspaceKey(s), StringComparer.OrdinalIgnoreCase)
            .OrderByDescending(g => g.Max(s => s.LastAt))
            .Take(10);

        foreach (var group in groups)
        {
            var wsKey = group.Key;
            var wsName = group.First().Workspace ?? "未标注目录";
            var activeInWs = group.Count(s => s.Active);
            var wsBtn = new Button
            {
                Style = Ui.S(_selKind == SelectionKind.NativeWorkspace && _selId == wsKey ? "SidebarItemSelectedStyle" : "SidebarItemButtonStyle"),
                Padding = new Thickness(8, 6, 8, 6),
                Content = Ui.Split(
                    Ui.Line(6, 1, Ui.Icon("\uE8B7", "IconSecondary", 13), Ui.Strong(wsName, wrap: false)),
                    activeInWs > 0 ? Ui.Badge($"{activeInWs} 活跃", Tone.Success) : Ui.Caption($"{group.Count()}", wrap: false)),
            };
            wsBtn.Click += (_, _) => Select(SelectionKind.NativeWorkspace, wsKey);
            _sidebarList.Children.Add(wsBtn);

            foreach (var s in group.OrderByDescending(x => x.LastAt).Take(4))
            {
                var label = !string.IsNullOrWhiteSpace(s.Title)
                    ? s.Title!
                    : $"{Fmt.Vendor(s.Vendor)} · {s.Model ?? "默认模型"}";
                var meta = Ui.Meta(s.Client ?? s.Model ?? Fmt.VendorShort(s.Vendor), s.Active ? "活跃" : Fmt.RelativeUnix(s.LastAt));
                var selected = _selKind == SelectionKind.NativeSession && _selId == s.Id;
                var item = new Button
                {
                    Style = Ui.S(selected ? "SidebarItemSelectedStyle" : "SidebarItemButtonStyle"),
                    Padding = new Thickness(20, 5, 8, 5),
                    Content = SidebarText(s.Active ? Ui.Dot(Tone.Success, 6) : Ui.VendorDot(s.Vendor, 6), label, meta),
                };
                item.Click += (_, _) => Select(SelectionKind.NativeSession, s.Id);
                _sidebarList.Children.Add(item);
            }
        }
    }

    private void Select(SelectionKind kind, string? id)
    {
        var changedProject = _selKind != kind || !string.Equals(_selId, id, StringComparison.OrdinalIgnoreCase);
        _selKind = kind;
        _selId = id;
        _explicitFlowPath = null;
        if (kind == SelectionKind.Home) _viewMode = ProjectViewMode.Overview;
        if (changedProject)
        {
            _flowProjectName = null;
            _selectedFlowNodeId = null;
            _selectedFlowDetail = null;
        }
        _ = Refresh(force: true);
    }

    private bool CanShowFlow() => _selKind is SelectionKind.NativeWorkspace or SelectionKind.Task or SelectionKind.NativeSession;

    private void SetProjectViewMode(ProjectViewMode mode)
    {
        if (!CanShowFlow()) mode = ProjectViewMode.Overview;
        if (_viewMode == mode) return;
        _viewMode = mode;
        if (mode == ProjectViewMode.Overview)
        {
            _ = _flowControl?.SuspendAsync();
        }
        RenderCenter();
        RenderInspector();
        RefreshCanvas(force: true);
    }

    /// <summary>刷新当前显示的那个画布视图；在概览里什么都不做</summary>
    private void RefreshCanvas(bool force)
    {
        _ = RefreshFlowAsync(force);
        _ = RefreshChangesAsync(force);
    }

    // ==================== 中间主工作区 ====================

    private void RenderCenter()
    {
        var onCanvas = CanShowFlow() && _viewMode != ProjectViewMode.Overview;
        _centerScroll.Visibility = onCanvas ? Visibility.Collapsed : Visibility.Visible;
        _centerScroll.IsTabStop = !onCanvas;
        _flowHost.Visibility = onCanvas ? Visibility.Visible : Visibility.Collapsed;
        UpdateInspectorVisibility();

        if (onCanvas)
        {
            _composerHost.Child = null;
            _composerHost.Visibility = Visibility.Collapsed;
            RenderFlowStageHeader();
            EnsureFlowHostMounted();
            return;
        }

        _centerHeaderHost.Child = null;
        _centerHeaderHost.Visibility = Visibility.Collapsed;
        _centerHeaderHost.BorderThickness = new Thickness(0);

        _centerBody.Children.Clear();
        _composerHost.Child = null;
        _composerHost.Visibility = Visibility.Collapsed;

        switch (_selKind)
        {
            case SelectionKind.Task when _selectedTaskDetail is not null:
                RenderTaskStage(_selectedTaskDetail);
                break;
            case SelectionKind.NativeWorkspace when !string.IsNullOrEmpty(_selId):
                RenderNativeWorkspaceStage(_selId!);
                break;
            case SelectionKind.NativeSession when !string.IsNullOrEmpty(_selId):
                RenderNativeSessionStage(_selId!);
                break;
            default:
                RenderHomeStage();
                break;
        }
    }

    private FrameworkElement BuildProjectModeToggle()
    {
        Button Tab(ProjectViewMode mode, string icon, string text, string? tip = null)
        {
            var tab = new Button
            {
                Content = Ui.H(5, Ui.Icon(icon, null, 12), new TextBlock { Text = text }),
                Style = Ui.S(_viewMode == mode ? "TabButtonSelectedStyle" : "TabButtonStyle"),
                FontSize = 12,
                Padding = new Thickness(10, 3, 10, 4),
            };
            tab.Click += (_, _) => SetProjectViewMode(mode);
            if (tip is not null) ToolTipService.SetToolTip(tab, tip);
            return tab;
        }

        return new Border
        {
            Style = Ui.S("SegmentSurface"),
            VerticalAlignment = VerticalAlignment.Center,
            Child = Ui.H(2,
                Tab(ProjectViewMode.Overview, "\uE8FD", "概览"),
                Tab(ProjectViewMode.Flow, "\uE9D9", "协作图", "查看 Agent 之间的协作、文件改动和分支合并记录"),
                Tab(ProjectViewMode.Changes, "\uE70F", "改动", "哪些文件还没合并、谁改的、合起来会不会冲突")),
        };
    }

    private void RenderFlowStageHeader()
    {
        var (title, subtitle) = CurrentFlowHeaderText();
        var changes = _viewMode == ProjectViewMode.Changes;
        var daysPicker = new ComboBox { FontSize = 12, MinWidth = 88 };
        foreach (var (lbl, d) in changes ? [("7 天", 7), ("14 天", 14), ("30 天", 30), ("90 天", 90)] : new[] { ("24 小时", 1), ("7 天", 7), ("30 天", 30) })
        {
            var item = new ComboBoxItem { Content = lbl, Tag = d };
            daysPicker.Items.Add(item);
            if (d == (changes ? _changeDays : _flowDays)) daysPicker.SelectedItem = item;
        }
        daysPicker.SelectionChanged += (_, _) =>
        {
            if (daysPicker.SelectedItem is not ComboBoxItem { Tag: int d } || d == (changes ? _changeDays : _flowDays)) return;
            if (changes) _changeDays = d;
            else _flowDays = d;
            RefreshCanvas(force: true);
        };
        if (changes) ToolTipService.SetToolTip(daysPicker, "超过这么久没动的分支不列出来");

        var refreshBtn = new Button
        {
            Content = Ui.Icon("\uE72C", null, 13),
            Style = Ui.S("ToolButtonStyle"),
            Padding = new Thickness(7, 5, 7, 5),
        };
        ToolTipService.SetToolTip(refreshBtn, "重新扫描项目日志与 Git 树");
        refreshBtn.Click += (_, _) => RefreshCanvas(force: true);

        var left = Ui.Line(12, 1,
            BuildProjectModeToggle(),
            Ui.V(2,
                Ui.Strong(title, wrap: false),
                Ui.Caption(subtitle, wrap: false)));
        var right = Ui.H(6, daysPicker, refreshBtn);
        if (!changes) right.Children.Add(InspectorToggleButton());

        _centerHeaderHost.Child = Ui.Split(left, right, 10);
        _centerHeaderHost.BorderThickness = new Thickness(0, 0, 0, 1);
        _centerHeaderHost.Visibility = Visibility.Visible;
    }

    private (string Title, string Subtitle) CurrentFlowHeaderText()
    {
        // 「改动」看的是整个项目，左边选中的是会话还是任务都一样
        if (_viewMode == ProjectViewMode.Changes && SelectedRepoPath() is { Length: > 0 } path)
            return (_flowProjectName ?? System.IO.Path.GetFileName(path.TrimEnd('\\', '/')), path);
        if (_selKind == SelectionKind.Task && _selectedTaskDetail is { } t)
            return (t.Title, Ui.Meta(t.TaskId, t.RepoPath ?? "无仓库路径"));
        if (_selKind == SelectionKind.NativeSession)
        {
            var s = (_native?.Sessions ?? []).FirstOrDefault(x => x.Id == _selId);
            if (s is not null) return (s.Workspace ?? s.Title ?? "项目信息流", Ui.Meta($"聚焦会话 {s.Client ?? Fmt.VendorShort(s.Vendor)}", s.Cwd));
        }
        var wsName = _flowProjectName ?? (_selId is not null ? System.IO.Path.GetFileName(_selId.TrimEnd('\\', '/')) : "项目信息流");
        return (string.IsNullOrWhiteSpace(wsName) ? "项目信息流" : wsName, _selId ?? _explicitFlowPath ?? "");
    }

    private void EnsureFlowHostMounted()
    {
        if (_flowControl is null)
        {
            _flowControl = new FlowGraphHost();
            _flowControl.NodeSelected += nodeId =>
            {
                _selectedFlowNodeId = nodeId;
                _ = LoadFlowNodeDetailAsync(nodeId);
            };
            _flowControl.NodeOpenRequested += HandleFlowNodeOpen;
            _flowControl.RefreshRequested += () => _ = RefreshFlowAsync(force: true);
            _flowControl.ExportRequested += fmt => _ = ExportFlowAsync(fmt);
            _flowControl.ChangesRequested += action =>
            {
                if (action == "open") SetProjectViewMode(ProjectViewMode.Changes);
                else _ = FetchRemotesAsync();
            };
            _flowHost.Children.Clear();
            _flowHost.Children.Add(_flowControl);
        }
        _ = _flowControl.EnsureInitializedAsync();
        _flowControl.ShowChanges(_viewMode == ProjectViewMode.Changes);
        if (_viewMode == ProjectViewMode.Flow && _lastFlowGraph is { } cached) _flowControl.PushGraphElement(cached);
    }

    /// <summary>选中的项目、任务或会话对应的目录</summary>
    private string? SelectedRepoPath()
    {
        if (_selKind == SelectionKind.Task) return _selectedTaskDetail?.RepoPath;
        var sessions = _native?.Sessions ?? [];
        if (_selKind == SelectionKind.NativeSession) return sessions.FirstOrDefault(s => s.Id == _selId)?.Cwd;
        var key = _explicitFlowPath ?? _selId;
        return sessions.Where(s => string.Equals(WorkspaceKey(s), key, StringComparison.OrdinalIgnoreCase))
            .Select(s => s.Cwd).FirstOrDefault(c => !string.IsNullOrEmpty(c)) ?? key;
    }

    private object BuildFlowParams() => _selKind switch
    {
        SelectionKind.Task when _selectedTaskDetail is { } t => new { taskId = t.TaskId, repoPath = t.RepoPath, days = _flowDays },
        SelectionKind.NativeSession => new { sessionId = _selId, repoPath = SelectedRepoPath(), days = _flowDays },
        _ => new { repoPath = SelectedRepoPath(), projectId = _explicitFlowPath ?? _selId, days = _flowDays },
    };

    private async Task RefreshChangesAsync(bool force)
    {
        if (!CanShowFlow() || _viewMode != ProjectViewMode.Changes) return;
        var path = SelectedRepoPath();
        var key = $"{path}:{_changeDays}";
        if (_changesLoading && !force && key == _changesKey) return;
        EnsureFlowHostMounted();
        var host = _flowControl!;
        // 连着刷新几次，或者中途换了项目，只认最后一次的结果
        var ticket = ++_changesTicket;
        if (key != _changesKey)
        {
            _changesKey = key;
            _lastChanges = null;
            _changesProblem = string.IsNullOrEmpty(path) ? "这里没有关联的目录，看不了改动。" : null;
            host.PushChanges(null);
            PushChangesState();
        }
        _changesLoading = !string.IsNullOrEmpty(path);
        if (string.IsNullOrEmpty(path)) return;

        try
        {
            if (host.IsListMode)
            {
                var text = await Svc.Call<string>("projectChanges", new { repoPath = path, days = _changeDays, text = true }, FlowTimeoutMs);
                if (ticket == _changesTicket && _viewMode == ProjectViewMode.Changes) host.ShowText(text);
                return;
            }
            var changes = await Svc.Call<JsonElement>("projectChanges", new { repoPath = path, days = _changeDays }, FlowTimeoutMs);
            if (ticket != _changesTicket || _viewMode != ProjectViewMode.Changes || !IsLoaded || App.Instance.Window is null) return;
            // 拉取失败的提示留到手动刷新，读取失败的读到了就撤掉
            if (_changesFailed || force) _changesProblem = null;
            _changesFailed = false;
            ShowChanges(changes);
        }
        catch (Exception ex)
        {
            if (ticket != _changesTicket || !IsLoaded) return;
            _changesFailed = true;
            _changesProblem = ex.Message;
            PushChangesState();
        }
        finally
        {
            if (ticket == _changesTicket) _changesLoading = false;
        }
    }

    private void ShowChanges(JsonElement changes)
    {
        _lastChanges = changes;
        if (changes.GetProperty("project").GetProperty("name").GetString() is { } name && name != _flowProjectName)
        {
            _flowProjectName = name;
            RenderFlowStageHeader();
        }
        _flowControl?.PushChanges(changes);
        PushChangesState();
    }

    private string? ChangesRoot => _lastChanges?.GetProperty("project").GetProperty("repoRoot").GetString();

    private void PushChangesState() => _flowControl?.SetChangesState(_changesProblem, ChangesRoot is { } root && _fetching.Contains(root));

    /// <summary>用户点了「拉取远端」。整个视图只有这一步联网</summary>
    private async Task FetchRemotesAsync()
    {
        if (ChangesRoot is not { } root || !_fetching.Add(root)) return;
        var key = _changesKey;
        _changesProblem = null;
        PushChangesState();
        string? problem;
        JsonElement? fetched = null;
        try
        {
            var result = await ChorusCli.RunAsync(["changes", "--fetch", $"--project={root}", $"--days={_changeDays}"]);
            problem = result.Ok ? null : result.ErrorMessage;
            fetched = result.Json;
        }
        catch (Exception ex)
        {
            problem = ex.Message;
        }
        _fetching.Remove(root);
        if (root != ChangesRoot) return;
        _changesProblem = problem;
        if (fetched is not { } changes || key != _changesKey || _viewMode != ProjectViewMode.Changes)
        {
            PushChangesState();
            return;
        }
        // 比拉取更早开始的读取作废
        _changesTicket++;
        _changesLoading = false;
        ShowChanges(changes);
    }

    private async Task RefreshFlowAsync(bool force)
    {
        if (!CanShowFlow() || _viewMode != ProjectViewMode.Flow) return;
        if (_flowLoading && !force) return;
        string Key() => $"{_selKind}:{_selId}:{_explicitFlowPath}:{_flowDays}";
        var queryKey = Key();
        // Worktree changes need not change any session or task metadata.
        if (!force && queryKey == _flowQueryKey && _lastFlowGraph is not null &&
            Environment.TickCount64 - _lastFlowRefresh < 30_000) return;

        _flowLoading = true;
        _flowError = null;
        try
        {
            EnsureFlowHostMounted();
            var graph = await Svc.Call<JsonElement>("projectFlow", BuildFlowParams(), FlowTimeoutMs);
            if (!IsLoaded || _viewMode != ProjectViewMode.Flow || App.Instance.Window is null || queryKey != Key()) return;

            _lastFlowGraph = graph;
            _flowQueryKey = queryKey;
            _lastFlowRefresh = Environment.TickCount64;
            _flowLoading = false;
            IndexFlowNodes(graph);
            _flowControl?.PushGraphElement(graph);
            RenderFlowStageHeader();
            if (!string.IsNullOrEmpty(_selectedFlowNodeId) && _flowNodeIndex.ContainsKey(_selectedFlowNodeId))
                await LoadFlowNodeDetailAsync(_selectedFlowNodeId);
            else
                RenderInspector();
        }
        catch (Exception ex)
        {
            _flowLoading = false;
            if (!IsLoaded || App.Instance.Window is null) return;
            _flowError = ex.Message;
            RenderInspector();
        }
        finally
        {
            _flowLoading = false;
        }
    }

    private void IndexFlowNodes(JsonElement graph)
    {
        _flowNodeIndex.Clear();
        if (graph.TryGetProperty("project", out var proj) && proj.ValueKind == JsonValueKind.Object)
        {
            _flowProjectId = proj.TryGetProperty("projectId", out var pid) ? pid.GetString() : _flowProjectId;
            _flowProjectName = proj.TryGetProperty("name", out var pname) ? pname.GetString() : _flowProjectName;
        }
        if (graph.TryGetProperty("nodes", out var nodes) && nodes.ValueKind == JsonValueKind.Array)
        {
            foreach (var n in nodes.EnumerateArray())
            {
                var id = n.TryGetProperty("id", out var idP) ? idP.GetString() : null;
                if (string.IsNullOrEmpty(id)) continue;
                var label = n.TryGetProperty("label", out var lP) ? lP.GetString() ?? id : id;
                var kind = n.TryGetProperty("kind", out var kP) ? kP.GetString() ?? "" : "";
                _flowNodeIndex[id] = (label, kind);
            }
        }
    }

    private async Task LoadFlowNodeDetailAsync(string? nodeId)
    {
        if (string.IsNullOrEmpty(nodeId) || string.IsNullOrEmpty(_flowProjectId))
        {
            _selectedFlowDetail = null;
            RenderInspector();
            return;
        }
        try
        {
            var detail = await Svc.Call<FlowNodeDetail>("flowNodeDetail", new { projectId = _flowProjectId, nodeId, days = _flowDays });
            if (_selectedFlowNodeId != nodeId) return;
            _selectedFlowDetail = detail;
            if (!_inspectorVisible)
            {
                _inspectorVisible = true;
                UpdateInspectorVisibility();
            }
            RenderInspector();
        }
        catch (Exception ex)
        {
            Log.Error("读取信息流节点详情失败", ex);
        }
    }

    private void HandleFlowNodeOpen(string nodeId)
    {
        if (_selectedFlowDetail?.Node.Id == nodeId)
        {
            var n = _selectedFlowDetail.Node;
            if (n.DispatchId is long did) { Parts.OpenDispatch(did); return; }
            if (!string.IsNullOrEmpty(n.FilePath))
            {
                var dir = System.IO.Path.GetDirectoryName(n.FilePath);
                if (!string.IsNullOrEmpty(dir)) Terminal.OpenFolder(dir);
                return;
            }
            if (!string.IsNullOrEmpty(n.MemoryId)) { App.Instance.Window?.GoTo("memory"); return; }
        }
        _selectedFlowNodeId = nodeId;
        _ = LoadFlowNodeDetailAsync(nodeId);
    }

    private async Task ExportFlowAsync(string format)
    {
        if (string.IsNullOrEmpty(_flowProjectId) || App.Instance.Window is null) return;
        try
        {
            var exported = await Svc.Call<FlowExportResult>("exportFlow", new { projectId = _flowProjectId, format, days = _flowDays, redact = true });
            var picker = new FileSavePicker { SuggestedFileName = System.IO.Path.GetFileNameWithoutExtension(exported.SuggestedName) };
            var ext = format switch { "html" => ".html", "mermaid" => ".mmd", "json" => ".json", _ => ".svg" };
            picker.FileTypeChoices.Add(format.ToUpperInvariant(), [ext]);
            InitializeWithWindow.Initialize(picker, App.Instance.Window.Hwnd);
            var file = await picker.PickSaveFileAsync();
            if (file is null) return;
            await File.WriteAllTextAsync(file.Path, exported.Content);
            var redactNote = exported.RedactedSecrets > 0 ? $"（已自动脱敏 {exported.RedactedSecrets} 处疑似密钥）" : "（已过 SecretGuard 脱敏扫描）";
            App.Instance.ShowMessage("导出信息流图完成", $"已保存到：\n{file.Path}\n{redactNote}");
        }
        catch (Exception ex)
        {
            App.Instance.ShowMessage("导出失败", ex.Message);
        }
    }

    private Button InspectorToggleButton()
    {
        _inspectorToggleLabel = new TextBlock { Text = _inspectorVisible ? "收起侧栏" : "展开侧栏" };
        var btn = Ui.SmallButton(Ui.H(5, Ui.Icon("\uE8A0", null, 13), _inspectorToggleLabel));
        btn.Click += (_, _) =>
        {
            _userToggledInspector = true;
            _inspectorVisible = !_inspectorVisible;
            UpdateInspectorVisibility();
        };
        return btn;
    }

    private void RenderHomeStage()
    {
        var o = _overview;
        var n = _native;

        _centerBody.Children.Add(StageTitle(
            Ui.V(4,
                Ui.Text("Chorus 协作工作台", "SubtitleTextBlockStyle", wrap: false),
                Ui.Caption("选择左侧项目，查看会话和协作图。")),
            InspectorToggleButton()));

        // 1. 顶部指标条（融合 Chorus + 本机原生实时态）
        var activeNative = n?.Sessions.Count(s => s.Active) ?? 0;
        var totalNative7d = n?.Sessions.Count ?? 0;
        _centerBody.Children.Add(Ui.StatStrip(
            ("需要你", (o?.Attention.Count ?? 0).ToString(), null, (o?.Attention.Count ?? 0) > 0 ? Tone.Critical : Tone.Success),
            ("Chorus 运行中", (o?.Running.Count ?? 0).ToString(), "由 Chorus 编排并运行中的 worker", (o?.Running.Count ?? 0) > 0 ? Tone.Accent : null),
            ("本机活跃会话", $"{activeNative} / {totalNative7d}", "过去 10 分钟活跃 / 近 7 天全部本机原生会话", activeNative > 0 ? Tone.Success : null),
            ("近 7 天 Token", Fmt.Tokens(n?.Total.Tokens ?? 0), "本机 Codex + Claude + Antigravity 总计", null)));

        // 2. 需要你（置顶高亮）
        if (o is not null && o.Attention.Count > 0)
        {
            _centerBody.Children.Add(Ui.SectionHeader("需要你立刻处理", $"{o.Attention.Count} 项"));
            _centerBody.Children.Add(Ui.Group(o.Attention.Select(a => Parts.Attention(a, Tickers))));
        }

        // 3. 正在运行与最近 Chorus 派遣
        if (o is not null && o.Running.Count > 0)
        {
            _centerBody.Children.Add(Ui.SectionHeader("Chorus 正在运行", $"{o.Running.Count} 个 worker"));
            _centerBody.Children.Add(Ui.Group(o.Running.Select(d => DispatchCard(d, showTask: true))));
        }

        // 4. 本机实时多 Agent 协作动态（解决“刚才的协作任务在 Chorus 里看不到”！）
        var recentSessions = (n?.Sessions ?? []).Take(8).ToList();
        var goUsage = Ui.SmallLink("完整用量与模型分配 →");
        goUsage.Click += (_, _) => App.Instance.Window?.GoTo("usage");
        _centerBody.Children.Add(Ui.SectionHeader("最近会话", recentSessions.Count > 0 ? $"{recentSessions.Count} 个" : null, goUsage));

        if (recentSessions.Count == 0)
        {
            _centerBody.Children.Add(Ui.Group(Ui.Row(Ui.Caption("近 7 天没有发现本机会话日志或客户端上报的活动。"))));
        }
        else
        {
            _centerBody.Children.Add(Ui.Group(recentSessions.Select(SessionRowCard)));
        }

        // 5. 最近结束的 Chorus 派遣
        if (o is not null && o.Recent.Count > 0)
        {
            var goHistory = Ui.SmallLink("全部历史 →");
            goHistory.Click += (_, _) => App.Instance.Window?.GoTo("history");
            _centerBody.Children.Add(Ui.SectionHeader("Chorus 最近派遣", null, goHistory));
            _centerBody.Children.Add(Ui.Group(o.Recent.Take(6).Select(d => DispatchCard(d, showTask: true))));
        }
    }

    private void RenderTaskStage(TaskDetailView t)
    {
        // 页头：任务名 + 状态 + 快捷操作
        var headerLeft = Ui.V(4,
            Ui.Line(8, 0,
                Ui.Text(t.Title, "SubtitleTextBlockStyle", wrap: false),
                Ui.Badge(Fmt.TaskStatus(t.Status), t.Status == "open" ? Tone.Accent : Tone.Neutral),
                t.CircuitOpen ? Ui.Badge("已熔断", Tone.Critical) : null),
            Ui.Caption(Ui.Meta(t.TaskId, $"协调者 {t.Coordinator}", t.RepoPath)));

        var actions = Ui.H(6, BuildProjectModeToggle());
        if (!string.IsNullOrEmpty(t.RepoPath))
        {
            var openDir = Ui.SmallButton("打开目录");
            openDir.Click += (_, _) => Terminal.OpenFolder(t.RepoPath!);
            actions.Children.Add(openDir);
        }
        if (t.CircuitOpen)
        {
            var resetBtn = Ui.SmallButton("重置熔断", accent: true);
            resetBtn.Click += async (_, _) =>
            {
                var err = await ChorusCli.ResetCircuitAsync(t.TaskId);
                if (err is not null) App.Instance.ShowMessage("重置熔断失败", err);
                else await Refresh(force: true);
            };
            actions.Children.Add(resetBtn);
        }
        if (t.Status == "open")
        {
            var closeBtn = Ui.SmallButton("标记完成");
            closeBtn.Click += async (_, _) =>
            {
                var err = await ChorusCli.CloseTaskAsync(t.TaskId, "done");
                if (err is not null) App.Instance.ShowMessage("关闭任务失败", err);
                else await Refresh(force: true);
            };
            actions.Children.Add(closeBtn);
        }
        actions.Children.Add(InspectorToggleButton());
        _centerBody.Children.Add(StageTitle(headerLeft, actions));

        // 目标 + 门禁摘要卡片
        var goalLines = Ui.V(8, Ui.Prose(t.Goal, select: true));
        if (t.Gates.Count > 0)
        {
            var gatesRow = Ui.H(6, Ui.Caption("硬门禁：", wrap: false));
            foreach (var g in t.Gates) gatesRow.Children.Add(Ui.Badge(g, Tone.Neutral));
            goalLines.Children.Add(gatesRow);
        }
        _centerBody.Children.Add(Ui.Card(goalLines, new Thickness(14, 12, 14, 12)));

        // 待审批置顶
        var pendingApprovals = t.Approvals.Where(a => a.Status == "pending").ToList();
        if (pendingApprovals.Count > 0)
        {
            _centerBody.Children.Add(Ui.SectionHeader("待你确认的审批", $"{pendingApprovals.Count} 条"));
            _centerBody.Children.Add(Ui.Group(pendingApprovals.Select(a => Parts.Approval(a, Tickers))));
        }

        // 派遣卡片流（Orca 风格 Coordinator → Worker 卡片！）
        _centerBody.Children.Add(Ui.SectionHeader("Worker 派遣记录", t.Dispatches.Count > 0 ? $"{t.Dispatches.Count} 次（点任意卡片看 Diff、门禁与完整回报）" : "还没有派遣，在下方直接下达第一条指令"));
        if (t.Dispatches.Count > 0)
        {
            _centerBody.Children.Add(Ui.Group(t.Dispatches.Select(d => DispatchCard(d, showTask: false))));
        }
        else
        {
            _centerBody.Children.Add(Ui.Group(Ui.Row(Ui.Caption("在下方选择档位（快速 / 常规 / 深入）或指定 Agent，即可直接启动后台 worker。"))));
        }

        // 底部吸底：即时派活台！
        if (t.Status == "open")
        {
            _composerHost.Child = BuildDispatchComposer(t);
            _composerHost.Visibility = Visibility.Visible;
        }
    }

    private void RenderNativeWorkspaceStage(string wsKey)
    {
        var sessions = (_native?.Sessions ?? [])
            .Where(s => string.Equals(WorkspaceKey(s), wsKey, StringComparison.OrdinalIgnoreCase))
            .OrderByDescending(s => s.LastAt)
            .ToList();
        var first = sessions.FirstOrDefault();
        var wsName = first?.Workspace ?? wsKey;
        var cwd = sessions.Select(s => s.Cwd).FirstOrDefault(c => !string.IsNullOrEmpty(c));
        var vendors = sessions.Select(s => s.Client ?? s.Vendor).Distinct().ToList();

        var actions = Ui.H(6, BuildProjectModeToggle());
        if (!string.IsNullOrEmpty(cwd))
        {
            var openBtn = Ui.SmallButton("打开目录");
            openBtn.Click += (_, _) => Terminal.OpenFolder(cwd!);
            actions.Children.Add(openBtn);
        }
        actions.Children.Add(InspectorToggleButton());

        _centerBody.Children.Add(StageTitle(
            Ui.V(4,
                Ui.Text(wsName, "SubtitleTextBlockStyle", wrap: false),
                Ui.Caption(cwd ?? "工作区路径未在日志中上报")),
            actions));

        _centerBody.Children.Add(Ui.StatStrip(
            ("参与客户端", vendors.Count.ToString(), string.Join(" / ", vendors.Select(Fmt.Vendor)), null),
            ("活跃会话", sessions.Count(s => s.Active).ToString(), "过去 10 分钟内有活动", sessions.Any(s => s.Active) ? Tone.Success : null),
            ("近 7 天会话", sessions.Count.ToString(), null, null),
            ("累计 Token", Fmt.Tokens(sessions.Sum(s => s.Tokens)), null, null)));

        _centerBody.Children.Add(Ui.SectionHeader("项目会话", $"{sessions.Count} 条"));
        _centerBody.Children.Add(Ui.Group(sessions.Select(SessionRowCard)));
    }

    private void RenderNativeSessionStage(string sessionId)
    {
        var s = (_native?.Sessions ?? []).FirstOrDefault(x => x.Id == sessionId);
        if (s is null)
        {
            RenderHomeStage();
            return;
        }

        var actions = Ui.H(6, BuildProjectModeToggle());
        if (!string.IsNullOrEmpty(s.Cwd))
        {
            var openBtn = Ui.SmallButton("打开目录");
            openBtn.Click += (_, _) => Terminal.OpenFolder(s.Cwd!);
            actions.Children.Add(openBtn);
        }
        actions.Children.Add(InspectorToggleButton());

        // 会话标题可能是整段交接包（多行长文本）：页头只放首行、最多两行，完整内容放 Tooltip
        var fullTitle = s.Title is { Length: > 0 } ? s.Title : $"会话 {s.Session}";
        var titleText = Ui.Text(Fmt.FirstLine(fullTitle, 160), "SubtitleTextBlockStyle", wrap: true, maxLines: 2);
        ToolTipService.SetToolTip(titleText, fullTitle);
        _centerBody.Children.Add(StageTitle(
            Ui.V(8,
                Ui.H(8, Ui.VendorPill(s.Vendor, s.Client ?? Fmt.Vendor(s.Vendor)), s.Active ? Ui.Badge("活跃中", Tone.Success) : Ui.Badge("已静默", Tone.Neutral), Ui.Caption(Fmt.RelativeUnix(s.LastAt), wrap: false)),
                titleText),
            actions));

        var facts = new List<(string, string)>
        {
            ("Agent", s.Client ?? Fmt.Vendor(s.Vendor)),
            s.Client is null ? ("模型 / Effort", Ui.Meta(s.Model ?? "默认", s.Effort ?? "默认")) : ("记录来源", "客户端上报的摘要与改动路径"),
            ("工作区", s.Cwd ?? s.Workspace ?? "未上报"),
            ("会话 ID", s.Session),
            ("时间范围", $"{DateTimeOffset.FromUnixTimeMilliseconds(s.StartedAt).ToLocalTime():MM-dd HH:mm} → {DateTimeOffset.FromUnixTimeMilliseconds(s.LastAt).ToLocalTime():MM-dd HH:mm}"),
            ("Token 用量", s.Client is not null ? "未上报" : $"总计 {Fmt.Tokens(s.Tokens)}（输入 {Fmt.Tokens(s.InputTokens)} · 缓存 {Fmt.Tokens(s.CachedInputTokens)} · 输出 {Fmt.Tokens(s.OutputTokens)} · {s.Requests:N0} 条）"),
        };
        _centerBody.Children.Add(Ui.Group(Ui.Row(Ui.KeyValues(facts, 92))));

        // 同工作区的其他协作者会话
        var peers = (_native?.Sessions ?? [])
            .Where(x => x.Id != s.Id && string.Equals(WorkspaceKey(x), WorkspaceKey(s), StringComparison.OrdinalIgnoreCase))
            .OrderByDescending(x => x.LastAt)
            .Take(6)
            .ToList();
        if (peers.Count > 0)
        {
            _centerBody.Children.Add(Ui.SectionHeader("同一工作区的其他协作会话", $"{peers.Count} 条"));
            _centerBody.Children.Add(Ui.Group(peers.Select(SessionRowCard)));
        }
    }

    // ==================== 即时派活台（底部 Composer） ====================

    private FrameworkElement BuildDispatchComposer(TaskDetailView task)
    {
        var draft = DraftFor(SelectionKind.Task, task.TaskId);
        var routeDesc = (string tier) =>
        {
            if (_routes?.Routes.TryGetValue(tier, out var r) == true)
                return $"{Fmt.TierLabel(tier)}档 · {Fmt.VendorShort(r.Vendor)}" + (string.IsNullOrEmpty(r.Model) ? "" : $"/{r.Model}");
            return $"{Fmt.TierLabel(tier)}档";
        };

        var targetPicker = UsagePage.Picker("派活目标", [
            (routeDesc("quick"), "tier:quick"),
            (routeDesc("balanced"), "tier:balanced"),
            (routeDesc("deep"), "tier:deep"),
            ("直接指定 Codex", "vendor:codex"),
            ("直接指定 Claude Code", "vendor:claude"),
            ("直接指定 Antigravity", "vendor:agy"),
        ], draft.Target ?? "tier:balanced");
        targetPicker.HorizontalAlignment = HorizontalAlignment.Stretch;
        targetPicker.SelectionChanged += (_, _) => draft.Target = UsagePage.Selected(targetPicker);

        var modePicker = UsagePage.Picker("模式", [
            ("只读审查 (read)", "read"),
            ("独立 Worktree 写 (write)", "write"),
        ], draft.Mode ?? "read");
        modePicker.HorizontalAlignment = HorizontalAlignment.Stretch;
        modePicker.SelectionChanged += (_, _) => draft.Mode = UsagePage.Selected(modePicker);

        var instructionBox = new TextBox
        {
            PlaceholderText = "给 worker 的具体指令，留空就按任务目标和硬约束做…",
            AcceptsReturn = false,
            Text = draft.Instruction,
        };
        _composerInput = instructionBox;
        instructionBox.TextChanging += (_, _) => draft.Instruction = instructionBox.Text;

        var status = Ui.Caption(draft.Status);
        var sendBtn = new Button
        {
            Content = Ui.H(6, Ui.Icon("\uE724", null, 13), new TextBlock { Text = "立即派活" }),
            Style = Ui.S("AccentButtonStyle"),
            IsEnabled = !draft.Dispatching,
        };

        var activeId = task.Dispatches.FirstOrDefault(d => d.DispatchId == task.ActiveDispatchId && d.Status is ("running" or "pending"))?.DispatchId;
        var hasActive = activeId.HasValue;
        if (draft.ActiveDispatchId != activeId)
        {
            draft.ActiveDispatchId = activeId;
            draft.Replace = hasActive;
        }
        var replaceCheck = new CheckBox
        {
            Content = "替换当前运行中的派遣",
            IsChecked = draft.Replace,
            Visibility = hasActive ? Visibility.Visible : Visibility.Collapsed,
            FontSize = 12,
        };
        replaceCheck.Checked += (_, _) => draft.Replace = true;
        replaceCheck.Unchecked += (_, _) => draft.Replace = false;

        sendBtn.Click += async (_, _) =>
        {
            if (draft.Dispatching) return;
            draft.Dispatching = true;
            sendBtn.IsEnabled = false;
            status.Text = draft.Status = "正在启动后台 worker…";
            var target = UsagePage.Selected(targetPicker);
            var mode = UsagePage.Selected(modePicker);
            string? tier = target.StartsWith("tier:") ? target["tier:".Length..] : null;
            string? vendor = target.StartsWith("vendor:") ? target["vendor:".Length..] : null;
            var instruction = instructionBox.Text;

            try
            {
                var (dispatchId, err) = await ChorusCli.DispatchAsync(task.TaskId, mode, tier, vendor,
                    instruction: instruction, replace: replaceCheck.IsChecked == true);
                if (err is null)
                {
                    if (draft.Instruction == instruction) draft.Instruction = "";
                    draft.Status = dispatchId is long d ? $"已启动派遣 d{d}，正在后台执行…" : "已启动后台派遣…";
                }
                else draft.Status = $"派活失败：{err}";
            }
            catch (Exception ex)
            {
                draft.Status = $"派活失败：{ex.Message}";
            }
            finally
            {
                draft.Dispatching = false;
                await Refresh(force: true);
            }
        };

        var routeLink = Ui.SmallLink("调整档位");
        routeLink.Click += (_, _) => Nav.Push(new ModelRoutesPage());

        var topRow = new Grid { ColumnSpacing = 8 };
        topRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1.15, GridUnitType.Star) });
        topRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        topRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        topRow.Children.Add(targetPicker);
        Grid.SetColumn(modePicker, 1);
        topRow.Children.Add(modePicker);
        Grid.SetColumn(routeLink, 2);
        topRow.Children.Add(routeLink);

        var inputRow = Ui.Split(instructionBox, sendBtn, 8);
        return hasActive ? Ui.V(8, topRow, inputRow, replaceCheck, status) : Ui.V(8, topRow, inputRow, status);
    }

    // ==================== 右侧上下文检查器 ====================

    private void RenderFlowInspector()
    {
        if (!string.IsNullOrEmpty(_flowError))
        {
            _inspectorBody.Children.Add(Ui.SectionHeader("信息流状态", "出错"));
            _inspectorBody.Children.Add(Ui.Card(Ui.Note(_flowError!), new Thickness(14, 12, 14, 12)));
            return;
        }

        if (_selectedFlowDetail is { } d)
        {
            var n = d.Node;
            var clearBtn = Ui.SmallLink("返回总览");
            clearBtn.Click += (_, _) =>
            {
                _selectedFlowNodeId = null;
                _selectedFlowDetail = null;
                _flowControl?.SelectNode(null);
                RenderInspector();
            };
            _inspectorBody.Children.Add(Ui.SectionHeader(FlowNodeKindLabel(n.Kind), null, clearBtn));

            var badges = Ui.H(6);
            if (!string.IsNullOrEmpty(n.Vendor)) badges.Children.Add(Ui.VendorPill(n.Vendor!));
            badges.Children.Add(Ui.Badge(FlowStatusLabel(n.Status), FlowStatusTone(n.Status)));
            if (n.IsMerge == true) badges.Children.Add(Ui.Badge("Merge", Tone.Success));
            if (n.StaleRejections is > 0) badges.Children.Add(Ui.Badge($"诈尸被拦 ×{n.StaleRejections}", Tone.Critical));

            var titleCard = Ui.V(8, badges, Ui.Strong(n.Label, wrap: true));
            if (!string.IsNullOrWhiteSpace(n.Subtitle))
                titleCard.Children.Add(Ui.Note(n.Subtitle!, select: true));
            _inspectorBody.Children.Add(Ui.Card(titleCard, new Thickness(14, 12, 14, 12)));

            // 核心属性（含三时刻 tSpawn -> tFinish -> tAbsorb）
            var facts = new List<(string, string)>();
            if (n.At > 0) facts.Add(("开始/发生", FormatLocalMs(n.At)));
            if (n.EndAt is long endMs && endMs > 0) facts.Add(("完成时刻", FormatLocalMs(endMs)));
            if (n.AbsorbAt is long absMs && absMs > 0)
            {
                var waitMs = n.EndAt is long f && absMs > f ? absMs - f : 0;
                facts.Add(("主代理吸收", waitMs >= 1000 ? $"{FormatLocalMs(absMs)}（等待 {Fmt.Duration(waitMs)}）" : FormatLocalMs(absMs)));
            }
            if (n.DurationMs is long dur && dur > 0) facts.Add(("耗时", Fmt.Duration(dur)));
            if (!string.IsNullOrEmpty(n.Model)) facts.Add(("模型", Ui.Meta(n.Model, n.Effort)));
            if (!string.IsNullOrEmpty(n.Role)) facts.Add(("角色", n.Role!));
            if (n.Tokens is long tok && tok > 0)
            {
                var tokDesc = n.InputTokens is long inp && n.OutputTokens is long outp
                    ? $"{Fmt.Tokens(tok)}（入 {Fmt.Tokens(inp)} · 缓存 {Fmt.Tokens(n.CachedInputTokens ?? 0)} · 出 {Fmt.Tokens(outp)}）"
                    : Fmt.Tokens(tok);
                facts.Add(("Token", tokDesc));
            }
            if (n.ReturnChars is long rc && rc > 0) facts.Add(("回传体量", $"{rc:N0} 字符"));
            if (!string.IsNullOrEmpty(n.Branch)) facts.Add(("分支", n.Branch!));
            if (!string.IsNullOrEmpty(n.ShortSha)) facts.Add(("Commit", n.ShortSha!));
            if (!string.IsNullOrEmpty(n.RelPath)) facts.Add(("文件路径", n.RelPath!));
            if (n.Insertions is > 0 || n.Deletions is > 0) facts.Add(("代码行数", $"+{n.Insertions ?? 0} / -{n.Deletions ?? 0}"));
            if (!string.IsNullOrEmpty(n.DecidedVia)) facts.Add(("裁决通道", n.DecidedVia!));
            if (facts.Count > 0)
                _inspectorBody.Children.Add(Ui.Group(Ui.Row(Ui.KeyValues(facts, 78))));

            // DeepSearch / Swarm 波次摘要
            if (d.Wave is { } w)
            {
                _inspectorBody.Children.Add(Ui.SectionHeader("波次汇流统计", $"{w.MemberCount} 代理"));
                var wFacts = new List<(string, string)>
                {
                    ("模式", FlowWavePatternLabel(w.Pattern)),
                    ("压缩比", $"{w.CompressionRatio:0.##}x"),
                    ("成功 / 失败", $"{w.SucceededCount} 成功 · {w.FailedCount} 失败" + (w.CrossVendorCount > 0 ? $" · {w.CrossVendorCount} 跨厂" : "")),
                    ("总消耗 / 回传", $"{Fmt.Tokens(w.TotalTokens)} tok → {w.TotalReturnChars:N0} 字"),
                };
                _inspectorBody.Children.Add(Ui.Group(Ui.Row(Ui.KeyValues(wFacts, 78))));
            }

            // 门禁结果
            if (d.Gates.Count > 0)
            {
                _inspectorBody.Children.Add(Ui.SectionHeader("确定性门禁", $"{d.Gates.Count(g => g.Passed)}/{d.Gates.Count}"));
                _inspectorBody.Children.Add(Ui.Group(d.Gates.Select(g => Ui.Row(Ui.V(4,
                    Ui.Split(Ui.Text(g.Command, null, wrap: false), Ui.Badge(g.Passed ? "通过" : "拦截", g.Passed ? Tone.Success : Tone.Critical)),
                    g.Output is { Length: > 0 } ? Ui.Mono(Fmt.FirstLine(g.Output, 180)) : null)))));
            }

            // 结论/全文片段
            var textBody = !string.IsNullOrWhiteSpace(d.FullText) ? d.FullText : n.Summary;
            if (!string.IsNullOrWhiteSpace(textBody))
            {
                _inspectorBody.Children.Add(Ui.SectionHeader("摘要 / 回报", d.FullTextTruncated ? "已截断" : null));
                _inspectorBody.Children.Add(Ui.Card(Ui.Note(textBody!, select: true, maxLines: 14), new Thickness(14, 12, 14, 12)));
            }

            // Diff stat
            if (!string.IsNullOrWhiteSpace(d.DiffStat))
            {
                _inspectorBody.Children.Add(Ui.SectionHeader("改动统计", null));
                _inspectorBody.Children.Add(Ui.Card(Ui.Mono(d.DiffStat!), new Thickness(14, 12, 14, 12)));
            }

            // 双向血缘快速跳转（上游 / 下游）
            if (d.UpstreamIds.Count > 0)
                AddFlowLineageSection("溯源上游", d.UpstreamIds);
            if (d.DownstreamIds.Count > 0)
                AddFlowLineageSection("影响下游", d.DownstreamIds);

            // 快捷操作（严守只读与终端确认底线）
            var actionRows = new List<UIElement>();
            if (n.DispatchId is long did)
            {
                var openD = new Button { Content = $"查看派遣 d{did} 完整现场 ↗", HorizontalAlignment = HorizontalAlignment.Stretch };
                openD.Click += (_, _) => Parts.OpenDispatch(did);
                actionRows.Add(openD);
            }
            if (n.Kind == "human_approval" && n.Status == "pending" && !string.IsNullOrEmpty(n.ApprovalId))
            {
                var btnRow = Ui.H(6);
                foreach (var b in Parts.DecisionButtons(n.ApprovalId!)) btnRow.Children.Add(b);
                actionRows.Add(btnRow);
            }
            if (d.Actions.Count > 0)
                actionRows.Add(Ui.CommandsButton("终端命令（复制执行）", d.Actions));
            if (actionRows.Count > 0)
            {
                _inspectorBody.Children.Add(Ui.SectionHeader("安全操作", "不代批不越权"));
                _inspectorBody.Children.Add(Ui.V(6, actionRows.ToArray()));
            }
            return;
        }

        // 未选中节点时：展示当前项目的信息流统计与交互速查
        _inspectorBody.Children.Add(Ui.SectionHeader("项目信息流总览", _flowLoading ? "扫描中…" : $"近 {_flowDays} 天"));
        if (_lastFlowGraph is { } g && g.TryGetProperty("stats", out var st) && st.ValueKind == JsonValueKind.Object)
        {
            long StatInt(string k) => st.TryGetProperty(k, out var p) && p.ValueKind == JsonValueKind.Number ? p.GetInt64() : 0;
            var rows = new List<(string, string)>
            {
                ("会话 / 子代理", $"{StatInt("sessions")} 主会话 · {StatInt("subagents")} 子代理（最深 {StatInt("maxSubagentDepth")} 层）"),
                ("DeepSearch 波次", $"{StatInt("burstWaves")} 组并发扇出簇"),
                ("跨厂商派遣", $"{StatInt("crossVendorDispatches")} 次" + (StatInt("staleFenced") > 0 ? $" · {StatInt("staleFenced")} 次诈尸被拦" : "")),
                ("人类介入", $"{StatInt("humanInterventions")} 次（审批 {StatInt("approvalsTotal")}）"),
                ("记忆共振", $"{StatInt("memoryLinks")} 条跨会话关联"),
                ("产出文件", $"{StatInt("filesOutput")} 代码文件 · {StatInt("docArtifacts")} 报告/文档"),
                ("Git 汇入", $"{StatInt("commitsMerged")}/{StatInt("commitsTotal")} 已合入主干 · {StatInt("unmergedBranches")} 未合并分支"),
                ("累计 Token", Fmt.Tokens(StatInt("totalTokens"))),
            };
            _inspectorBody.Children.Add(Ui.Group(Ui.Row(Ui.KeyValues(rows, 92))));
        }
        else
        {
            _inspectorBody.Children.Add(Ui.Card(Ui.Note(_flowLoading ? "正在聚合多厂商日志与 Git 提交树…" : "点选左侧画布上的任意节点查看完整血缘与证据。"), new Thickness(14, 12, 14, 12)));
        }

        if (_flowControl?.IsListMode == true) return;
        _inspectorBody.Children.Add(Ui.SectionHeader("画布交互速查", null));
        _inspectorBody.Children.Add(Ui.Card(Ui.V(8,
            Ui.Note("滚轮缩放 / 左键拖拽平移，按 F 适配全图"),
            Ui.Note("双击主会话轨或放大即可展开子代理三时刻条"),
            Ui.Note("点击 ⚡ 波次流束打开 DeepSearch 汇流漏斗"),
            Ui.Note("点任意文件/Commit 反向追根，点顶部人类节点正向看涟漪"),
            Ui.Note("数字键 1–4 切换四维透镜，Space 播放时间机回放")), new Thickness(14, 12, 14, 12)));
    }

    private void AddFlowLineageSection(string title, List<string> ids)
    {
        _inspectorBody.Children.Add(Ui.SectionHeader(title, $"{ids.Count} 个节点"));
        var items = ids.Take(8).Select(id =>
        {
            var (lbl, kind) = _flowNodeIndex.TryGetValue(id, out var info) ? info : (id, "");
            return Ui.Row(Ui.Split(
                Ui.V(4, Ui.Text(Fmt.FirstLine(lbl, 46), null, wrap: false), Ui.Caption(FlowNodeKindLabel(kind), wrap: false)),
                Ui.Chevron()), () =>
            {
                _selectedFlowNodeId = id;
                _flowControl?.FocusNode(id);
                _flowControl?.SelectNode(id);
                _ = LoadFlowNodeDetailAsync(id);
            });
        });
        _inspectorBody.Children.Add(Ui.Group(items));
    }

    private static string FormatLocalMs(long ms) =>
        DateTimeOffset.FromUnixTimeMilliseconds(ms).ToLocalTime().ToString("MM-dd HH:mm:ss");

    private static string FlowNodeKindLabel(string kind) => kind switch
    {
        "human_turn" => "人类指令 / 介入",
        "human_approval" => "人类审批裁决",
        "human_contract" => "人类硬约束",
        "human_git_action" => "人工 Git 操作",
        "session_turn" => "主会话回合",
        "subagent" => "子代理",
        "burst_wave" => "并发扇出波次簇",
        "chorus_dispatch" => "Chorus 跨厂派遣",
        "board_entry" => "布告板条目",
        "memory_item" => "本地共享记忆",
        "artifact" => "产出文件 / 文档",
        "git_commit" => "Git 提交",
        _ => string.IsNullOrEmpty(kind) ? "节点" : kind,
    };

    private static string FlowWavePatternLabel(string pattern) => pattern switch
    {
        "deepsearch" => "DeepSearch 深度调研波次",
        "swarm" => "Swarm 协同军团波次",
        "cross_vendor_fanout" => "跨厂商混合并行波次",
        _ => "并行子代理波次",
    };

    private static string FlowStatusLabel(string status) => status switch
    {
        "ok" => "完成",
        "running" => "运行中",
        "waiting" => "等待中",
        "failed" => "失败",
        "abandoned" => "已放弃",
        "fenced" => "围栏拦截",
        "pending" => "待处理",
        "unmerged" => "待合并",
        "uncommitted" => "未提交",
        _ => status,
    };

    private static Tone FlowStatusTone(string status) => status switch
    {
        "ok" => Tone.Success,
        "running" => Tone.Accent,
        "waiting" or "pending" or "unmerged" or "uncommitted" => Tone.Caution,
        "failed" or "fenced" => Tone.Critical,
        _ => Tone.Neutral,
    };

    private void RenderInspector()
    {
        _inspectorBody.Children.Clear();

        if (CanShowFlow() && _viewMode == ProjectViewMode.Flow)
        {
            RenderFlowInspector();
            return;
        }

        if (_selKind == SelectionKind.Task && _selectedTaskDetail is { } t)
        {
            // 1. 硬约束（Chorus 核心优势：永不裁剪的必达契约）
            var openContracts = t.Board.Where(b => b.Kind == "contract" && b.Status == "open").ToList();
            _inspectorBody.Children.Add(Ui.SectionHeader("硬约束 (Contracts)", $"{openContracts.Count} 条"));
            if (openContracts.Count == 0)
            {
                _inspectorBody.Children.Add(Ui.Card(Ui.Note("暂无硬约束。所有硬约束会在每次跨厂商交接时强制带入，永不裁剪。"), new Thickness(14, 12, 14, 12)));
            }
            else
            {
                _inspectorBody.Children.Add(Ui.Group(openContracts.Select(c => Ui.Row(Ui.V(4,
                    Ui.Split(Ui.Badge(c.EntryId, Tone.Accent), Ui.Caption(Fmt.Relative(c.CreatedAt), wrap: false)),
                    Ui.Prose(c.Body.Trim(), select: true))))));
            }

            // 行内添加硬约束
            if (t.Status == "open")
            {
                var draft = DraftFor(SelectionKind.Task, t.TaskId);
                var contractInput = new TextBox { PlaceholderText = "新增一条硬约束…", FontSize = 12, Text = draft.Contract };
                _contractInput = contractInput;
                contractInput.TextChanging += (_, _) => draft.Contract = contractInput.Text;
                var addContract = Ui.SmallButton("添加");
                addContract.IsEnabled = !draft.PostingContract;
                addContract.Click += async (_, _) =>
                {
                    var body = contractInput.Text;
                    if (draft.PostingContract || string.IsNullOrWhiteSpace(body)) return;
                    draft.PostingContract = true;
                    addContract.IsEnabled = false;
                    try
                    {
                        var err = await ChorusCli.PostBoardAsync(t.TaskId, "contract", body);
                        if (err is not null) App.Instance.ShowMessage("添加硬约束失败", err);
                        else if (draft.Contract == body) draft.Contract = "";
                    }
                    catch (Exception ex)
                    {
                        App.Instance.ShowMessage("添加硬约束失败", ex.Message);
                    }
                    finally
                    {
                        draft.PostingContract = false;
                        await Refresh(force: true);
                    }
                };
                _inspectorBody.Children.Add(Ui.Split(contractInput, addContract, 6));
            }

            // 2. 相关本地软记忆（与硬约束严格分离，新会话派遣时自动附带）
            var goMem = Ui.SmallLink("记忆库 →");
            goMem.Click += (_, _) => App.Instance.Window?.GoTo("memory");
            _inspectorBody.Children.Add(Ui.SectionHeader("相关本地软记忆", _selectedTaskMemories.Count > 0 ? $"{_selectedTaskMemories.Count} 条" : "无命中", goMem));
            if (_selectedTaskMemories.Count == 0)
            {
                _inspectorBody.Children.Add(Ui.Card(Ui.Note("工作区记忆库暂无与当前任务匹配的条目（私人区记忆永远不会带入代码派遣）。"), new Thickness(14, 12, 14, 12)));
            }
            else
            {
                _inspectorBody.Children.Add(Ui.Group(_selectedTaskMemories.Select(m => Ui.Row(Ui.V(4,
                    Ui.Split(Ui.Badge(Fmt.MemoryType(m.Type), Tone.Neutral), Ui.Caption($"信任 {m.TrustScore}", wrap: false)),
                    Ui.Note(Fmt.FirstLine(m.Summary, 90))),
                    () => App.Instance.Window?.GoTo("memory")))));
            }

            // 3. 各家会话游标
            if (t.Sessions.Count > 0)
            {
                _inspectorBody.Children.Add(Ui.SectionHeader("双层会话游标", $"{t.Sessions.Count} 家"));
                _inspectorBody.Children.Add(Ui.Group(t.Sessions.Select(s => Ui.Row(Ui.V(4,
                    Ui.Split(Ui.VendorPill(s.Vendor), Ui.Caption(s.BehindBy == 0 ? "已同步" : $"落后 {s.BehindBy} 条", wrap: false)),
                    Ui.Caption(s.NativeSessionId, wrap: false))))));
            }

            // 3. 最新布告板进展/问题
            var others = t.Board.Where(b => !(b.Kind == "contract" && b.Status == "open")).Reverse().Take(8).ToList();
            if (others.Count > 0)
            {
                _inspectorBody.Children.Add(Ui.SectionHeader("布告板进展", $"{others.Count} 条"));
                _inspectorBody.Children.Add(Ui.Group(others.Select(b => Ui.Row(Ui.V(4,
                    Ui.Split(Ui.Badge(Fmt.BoardKind(b.Kind), b.Kind == "question" ? Tone.Caution : Tone.Neutral), Ui.Caption(Fmt.Relative(b.CreatedAt), wrap: false)),
                    Ui.Note(Fmt.FirstLine(b.Body, 110)))))));
            }
            return;
        }

        // 默认检查器：当前三档位配置速览 + 全局待办
        var editRoutes = Ui.SmallLink("配置 →");
        editRoutes.Click += (_, _) => Nav.Push(new ModelRoutesPage());
        _inspectorBody.Children.Add(Ui.SectionHeader("当前派遣档位", null, editRoutes));
        if (_routes is not null)
        {
            var rows = new List<UIElement>();
            foreach (var tier in new[] { "quick", "balanced", "deep" })
            {
                if (!_routes.Routes.TryGetValue(tier, out var r)) continue;
                rows.Add(Ui.Row(Ui.V(4,
                    Ui.Split(Ui.Text(Fmt.TierLabel(tier), null, wrap: false), Ui.VendorPill(r.Vendor, Fmt.VendorShort(r.Vendor))),
                    Ui.Caption(Ui.Meta(string.IsNullOrEmpty(r.Model) ? "CLI 默认模型" : r.Model, string.IsNullOrEmpty(r.Effort) ? "默认 effort" : $"effort: {r.Effort}"), wrap: false))));
            }
            if (rows.Count > 0) _inspectorBody.Children.Add(Ui.Group(rows));
        }

        if (_selKind != SelectionKind.Home)
        {
            var att = _overview?.Attention ?? [];
            _inspectorBody.Children.Add(Ui.SectionHeader("需要你", att.Count > 0 ? $"{att.Count} 项" : "已清空"));
            if (att.Count == 0)
            {
                _inspectorBody.Children.Add(Ui.Card(Ui.WithIcon(Ui.Icon("\uE73E", "IconSuccess", 15), Ui.Note("目前没有待批审批、追问或失败任务。")), new Thickness(14, 12, 14, 12)));
            }
            else
            {
                _inspectorBody.Children.Add(Ui.Group(att.Take(6).Select(a => Ui.Row(Ui.V(4,
                    Ui.Split(Ui.Badge(Fmt.AttentionKind(a.Kind), a.Tone == "critical" ? Tone.Critical : Tone.Caution), Ui.Caption(Fmt.Relative(a.CreatedAt), wrap: false)),
                    Ui.Prose(Fmt.FirstLine(a.Title, 80), maxLines: 3),
                    Ui.Caption(a.TaskTitle, wrap: false)),
                    () => Select(SelectionKind.Task, a.TaskId)))));
            }
        }
        else
        {
            // 总览态右侧显示各家实时额度简卡，避免和中间栏的「需要你」重复
            var goUsage = Ui.SmallLink("详情 →");
            goUsage.Click += (_, _) => App.Instance.Window?.GoTo("usage");
            _inspectorBody.Children.Add(Ui.SectionHeader("三端额度速览", null, goUsage));
            var providers = _native?.ProviderQuotas ?? [];
            if (providers.Count > 0)
            {
                var qRows = providers.Select(p =>
                {
                    var top = p.Windows.OrderByDescending(w => w.UsedPercent).ThenBy(w => w.Minutes).FirstOrDefault();
                    var reset = Fmt.ResetShort(top?.ResetsAt);
                    return Ui.Row(Ui.V(8,
                        Ui.Split(Ui.H(6, Ui.VendorDot(p.Vendor, 7), Ui.Text(Fmt.Vendor(p.Vendor), null, wrap: false)),
                            Ui.Num(Ui.Caption(top is not null ? $"{top.UsedPercent:0.#}%" : p.Status == "loading" ? "读取中…" : "无读数", wrap: false))),
                        Ui.QuotaBar(top?.UsedPercent ?? 0, p.Vendor, 5),
                        top is null
                            ? Ui.Note(p.Note ?? "暂无读数")
                            : Ui.Split(Ui.Caption(UsagePage.QuotaWindowShort(top), wrap: false), reset == "" ? null : Ui.Num(Ui.Caption($"{reset} 重置", wrap: false)), 8)));
                });
                _inspectorBody.Children.Add(Ui.Group(qRows));
            }

            // 快捷入口：集中记忆与各 Agent 人格设定
            _inspectorBody.Children.Add(Ui.SectionHeader("记忆与人格", "跨 Agent 共享"));
            _inspectorBody.Children.Add(Ui.Group(
                Ui.Row(Ui.Split(
                    Ui.WithIcon(Ui.Icon("\uE82D", "IconAccent", 15), Ui.V(4, Ui.Text("集中本地记忆库"), Ui.Note("查看今日新增、全文检索与浅层快照")), 10),
                    Ui.Chevron()), () => App.Instance.Window?.GoTo("memory")),
                Ui.Row(Ui.Split(
                    Ui.WithIcon(Ui.Icon("\uE77B", "IconAccent", 15), Ui.V(4, Ui.Text("Agent 人格工作室"), Ui.Note("为 Claude / Codex / AGY 定制人格并同步")), 10),
                    Ui.Chevron()), () => App.Instance.Window?.GoTo("personas"))));
        }
    }

    // ==================== 卡片组件与侧栏 ====================

    private FrameworkElement DispatchCard(DispatchView d, bool showTask)
    {
        var headLeft = Ui.Line(8, 3,
            Ui.VendorPill(d.Vendor),
            Ui.Strong($"d{d.DispatchId}", wrap: false),
            Ui.Badge(Fmt.DispatchStatus(d.Status), Fmt.DispatchTone(d.Status)),
            Ui.Caption(Ui.Meta(Fmt.Mode(d.Mode), d.Model, d.Effort), wrap: false));

        var duration = Ui.Num(new TextBlock { Style = Ui.S("CaptionSecondary"), VerticalAlignment = VerticalAlignment.Center });
        var started = Fmt.Parse(d.StartedAt);
        if (d.Status is "running" or "pending" && started is not null)
        {
            void Tick() => duration.Text = $"已跑 {Fmt.Duration((long)(DateTimeOffset.Now - started.Value).TotalMilliseconds)}";
            Tick();
            Tickers.Add(Tick);
        }
        else
        {
            duration.Text = Ui.Meta(Fmt.Duration(d.DurationMs), Fmt.Relative(d.EndedAt ?? d.CreatedAt));
        }

        var body = Ui.V(4, Ui.Split(headLeft, duration));
        if (showTask) body.Children.Add(Ui.Caption($"任务：{d.TaskTitle}", wrap: false));

        var gist = d.Status is "failed" or "unknown" ? Fmt.FirstLine(d.Error ?? d.Summary, 160) : Fmt.FirstLine(d.Summary, 160);
        if (!string.IsNullOrEmpty(gist)) body.Children.Add(Ui.Prose(gist, maxLines: 2));

        var footerLeft = Ui.H(8);
        if (d.Gates.Count > 0)
        {
            var pass = d.Gates.Count(g => g.Passed);
            footerLeft.Children.Add(Ui.Badge($"门禁 {pass}/{d.Gates.Count}", pass == d.Gates.Count ? Tone.Success : Tone.Critical));
        }
        if (d.FilesChanged is int fc && fc > 0) footerLeft.Children.Add(Ui.Badge($"{fc} 个文件改动", Tone.Neutral));
        if (d.Usage is not null) footerLeft.Children.Add(Ui.Caption($"{Fmt.Tokens(d.Usage.InputTokens + d.Usage.OutputTokens)} token", wrap: false));

        var footerRight = Ui.H(6);
        if (d.Status is "running" or "pending")
        {
            var stopBtn = Ui.SmallButton("中止");
            stopBtn.Click += async (_, _) =>
            {
                stopBtn.IsEnabled = false;
                var err = await ChorusCli.AbandonDispatchAsync(d.TaskId, d.DispatchId);
                if (err is not null) App.Instance.ShowMessage("中止派遣失败", err);
                else await Refresh(force: true);
            };
            footerRight.Children.Add(stopBtn);
        }
        var openDetail = Ui.SmallLink("查看现场 / Diff ↗");
        openDetail.Click += (_, _) => Parts.OpenDispatch(d.DispatchId);
        footerRight.Children.Add(openDetail);

        body.Children.Add(Ui.Split(footerLeft, footerRight));
        return Ui.Row(body);
    }

    private FrameworkElement SessionRowCard(NativeSessionSummary s)
    {
        var left = Ui.V(4,
            Ui.Line(8, 2,
                Ui.VendorPill(s.Vendor, s.Client ?? Fmt.VendorShort(s.Vendor)),
                s.Active ? Ui.Badge("活跃", Tone.Success) : null,
                Ui.Text(s.Title ?? $"会话 {s.Session[..Math.Min(8, s.Session.Length)]}", null, wrap: false)),
            Ui.Caption(s.Client is null ? Ui.Meta(s.Workspace ?? "未标注工作区", s.Model ?? "默认模型", s.Effort, $"{s.Requests:N0} 条调用")
                : Ui.Meta(s.Workspace, "客户端上报"), wrap: false));
        var right = Ui.V(4,
            Ui.Num(new TextBlock { Text = s.Client is null ? Fmt.Tokens(s.Tokens) + " tok" : "", Style = Ui.S("CaptionSecondary"), HorizontalAlignment = HorizontalAlignment.Right }),
            Ui.Num(new TextBlock { Text = s.Active ? "刚刚活跃" : Fmt.RelativeUnix(s.LastAt), Style = Ui.S("CaptionSecondary"), HorizontalAlignment = HorizontalAlignment.Right }));
        return Ui.Row(Ui.Split(left, Ui.H(12, right, Ui.Chevron()), 24), () => Select(SelectionKind.NativeSession, s.Id));
    }

    private static FrameworkElement SidebarHeader(string title, UIElement? right)
    {
        var g = Ui.Split(new TextBlock { Text = title, Style = Ui.S("CaptionSecondary"), FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center }, right, 6);
        g.Margin = new Thickness(8, 20, 6, 4);
        return g;
    }

    /// <summary>各种页头：标题和下面第一块内容之间多留一点</summary>
    private static Grid StageTitle(UIElement left, FrameworkElement right)
    {
        var g = Ui.Header(left, right);
        g.Margin = new Thickness(0, 0, 0, 8);
        return g;
    }

    /// <summary>侧栏里的一项：圆点或图标，右边一行名字、一行说明</summary>
    private static Grid SidebarText(FrameworkElement mark, string title, string subtitle) =>
        Ui.WithIcon(mark, Ui.V(2, Ui.Text(title, null, wrap: false), Ui.Caption(subtitle, wrap: false)), 8);

    private static Button SidebarItem(string glyph, string title, string subtitle, Tone badgeTone, bool selected, Action onClick)
    {
        var b = new Button
        {
            Style = Ui.S(selected ? "SidebarItemSelectedStyle" : "SidebarItemButtonStyle"),
            Content = Ui.Split(
                SidebarText(Ui.Icon(glyph, "IconSecondary", 14), title, subtitle),
                badgeTone == Tone.Critical ? Ui.Dot(Tone.Critical, 7) : null),
        };
        b.Click += (_, _) => onClick();
        return b;
    }

    private static Button SidebarDotItem(Tone dotTone, string title, string subtitle, bool selected, Action onClick)
    {
        var b = new Button
        {
            Style = Ui.S(selected ? "SidebarItemSelectedStyle" : "SidebarItemButtonStyle"),
            Content = SidebarText(Ui.Dot(dotTone, 7), title, subtitle),
        };
        b.Click += (_, _) => onClick();
        return b;
    }

    private static string WorkspaceKey(NativeSessionSummary s) =>
        !string.IsNullOrWhiteSpace(s.Cwd) ? s.Cwd! : !string.IsNullOrWhiteSpace(s.Workspace) ? s.Workspace! : "__unknown__";

    private static bool Matches(string query, params string?[] fields)
    {
        if (string.IsNullOrWhiteSpace(query)) return true;
        return fields.Any(f => !string.IsNullOrEmpty(f) && f.Contains(query, StringComparison.OrdinalIgnoreCase));
    }
}
