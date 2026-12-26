using System.Text.Json;
using Chorus.Desktop.Models;
using Chorus.Desktop.Services;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Chorus.Desktop.Pages;

// 所有页面的底座：一行页头（返回键、标题、右侧控件）+ 可滚动的内容区。
// 拉数据、出错提示、数据变了自动刷新（防抖）、每秒走一次的小计时器都在这里。
// 标签页（概览、任务、历史、设置）不显示大标题：标签本身就说明了在哪；点进去的详情页才有标题和返回键。
internal abstract class PageBase : UserControl
{
    protected readonly StackPanel Body = new() { Spacing = 8 };
    protected readonly StackPanel HeaderLeft = new() { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center };
    protected readonly StackPanel HeaderRight = new() { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center };
    protected readonly Dictionary<string, bool> Expanded = new();
    /// <summary>每秒调用一次（倒计时、运行时长）；每次重画时清空</summary>
    protected readonly List<Action> Tickers = new();

    // 所有标签页同一个宽度：来回切换时左边界不动
    private const double MaxContentWidth = 1000;

    private readonly Button _back = new() { Style = Ui.S("ToolButtonStyle"), Content = new FontIcon { Glyph = "", FontSize = 14 }, Visibility = Visibility.Collapsed, VerticalAlignment = VerticalAlignment.Center };
    private readonly TextBlock _title = new() { Style = Ui.S("SubtitleTextBlockStyle"), TextTrimming = TextTrimming.CharacterEllipsis, TextWrapping = TextWrapping.NoWrap, VerticalAlignment = VerticalAlignment.Center };
    private readonly TextBlock _subtitle = new() { Style = Ui.S("CaptionSecondary"), TextWrapping = TextWrapping.NoWrap, TextTrimming = TextTrimming.CharacterEllipsis, Visibility = Visibility.Collapsed };
    private readonly StackPanel _titles;
    private readonly Grid _header;
    private readonly Border _headerHost;
    private readonly Grid _inner;
    private readonly ScrollViewer _scroll;
    private readonly DispatcherTimer _ticker = new() { Interval = TimeSpan.FromSeconds(1) };
    private readonly DispatcherTimer _debounce = new() { Interval = TimeSpan.FromMilliseconds(250) };
    private bool _loading;
    private bool _again;
    private string? _lastJson;
    private bool _loadedOnce;

    protected static ChorusService Svc => ChorusService.Instance;
    protected static Navigator Nav => App.Instance.Window!.Navigator;

    /// <summary>设置页这类正在编辑的页面不随数据变化重画</summary>
    protected virtual bool RefreshOnDataChange => true;

    protected PageBase(string? title = null)
    {
        _title.Text = title ?? "";
        _title.Visibility = title is null ? Visibility.Collapsed : Visibility.Visible;
        _back.Click += (_, _) => Nav.Back();
        ToolTipService.SetToolTip(_back, "返回");

        _titles = Ui.V(2, _title, _subtitle);
        _titles.VerticalAlignment = VerticalAlignment.Center;
        var left = Ui.H(10, _back, _titles, HeaderLeft);
        _header = Ui.Split(left, HeaderRight, 16);
        _headerHost = new Border
        {
            Padding = new Thickness(20, 10, 20, 12),
            HorizontalAlignment = HorizontalAlignment.Stretch,
            Child = _header,
        };

        // WinUI 3 中把带 MaxWidth 的 Stretch 元素直接塞进 ScrollViewer 时，若内容自然宽度 < MaxWidth < 视口宽度，
        // ScrollContentPresenter 会按自然宽度居中偏移、却按 MaxWidth 排版，导致右侧整块被裁切。
        // 用满宽外层容器 + 按实际视口宽度动态切换 Stretch / 固定 MaxContentWidth 居中，所有分辨率都精准对齐。
        _inner = new Grid { Padding = new Thickness(20, 2, 20, 28), HorizontalAlignment = HorizontalAlignment.Stretch };
        _inner.Children.Add(Body);
        var scrollHost = new Border { HorizontalAlignment = HorizontalAlignment.Stretch, Child = _inner };
        _scroll = new ScrollViewer
        {
            Content = scrollHost,
            HorizontalScrollMode = ScrollMode.Disabled,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
        };

        var root = new Grid();
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        root.Children.Add(_headerHost);
        Grid.SetRow(_scroll, 1);
        root.Children.Add(_scroll);
        Content = root;

        root.SizeChanged += (_, e) => SyncContentWidth(e.NewSize.Width, _scroll.ViewportWidth);
        _scroll.SizeChanged += (_, e) => SyncContentWidth(root.ActualWidth, _scroll.ViewportWidth > 0 ? _scroll.ViewportWidth : e.NewSize.Width);

        _ticker.Tick += (_, _) =>
        {
            foreach (var t in Tickers.ToList()) t();
        };
        _debounce.Tick += (_, _) =>
        {
            _debounce.Stop();
            _ = Refresh();
        };
        Loaded += (_, _) =>
        {
            SyncContentWidth(ActualWidth, _scroll.ViewportWidth);
            _ticker.Start();
        };
        Unloaded += (_, _) => _ticker.Stop();
        UpdateHeaderVisibility();
    }

    private void SyncContentWidth(double rootWidth, double scrollViewportWidth)
    {
        if (rootWidth > 0)
        {
            var constrainHeader = rootWidth > MaxContentWidth;
            _headerHost.Width = constrainHeader ? MaxContentWidth : double.NaN;
            _headerHost.HorizontalAlignment = constrainHeader ? HorizontalAlignment.Center : HorizontalAlignment.Stretch;
        }
        var bodyWidth = scrollViewportWidth > 0 ? scrollViewportWidth : rootWidth;
        if (bodyWidth > 0)
        {
            var constrainBody = bodyWidth > MaxContentWidth;
            _inner.Width = constrainBody ? MaxContentWidth : double.NaN;
            _inner.HorizontalAlignment = constrainBody ? HorizontalAlignment.Center : HorizontalAlignment.Stretch;
        }
    }

    public void SetBackVisible(bool visible)
    {
        _back.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
        UpdateHeaderVisibility();
    }

    protected void SetTitle(string title)
    {
        _title.Text = title;
        _title.Visibility = Visibility.Visible;
        UpdateHeaderVisibility();
    }

    protected void SetSubtitle(string? text)
    {
        _subtitle.Text = text ?? "";
        _subtitle.Visibility = string.IsNullOrEmpty(text) ? Visibility.Collapsed : Visibility.Visible;
        UpdateHeaderVisibility();
    }

    // 页头里什么都没有（概览页）就整行收起，内容顶上去
    protected void UpdateHeaderVisibility()
    {
        // 没有标题的标签页：标题那一格也收起来，不然它前后的间距会把标签推得比正文靠右
        _titles.Visibility = _title.Visibility == Visibility.Collapsed && _subtitle.Visibility == Visibility.Collapsed ? Visibility.Collapsed : Visibility.Visible;
        var empty = _back.Visibility == Visibility.Collapsed && _title.Visibility == Visibility.Collapsed && _subtitle.Visibility == Visibility.Collapsed
                    && HeaderLeft.Children.Count == 0 && HeaderRight.Children.Count == 0;
        _headerHost.Visibility = empty ? Visibility.Collapsed : Visibility.Visible;
        // 没有页头的页面（设置）：第一行别贴着标题栏
        _inner.Padding = new Thickness(20, empty ? 14 : 2, 20, 28);
    }

    /// <summary>导航到这一页或窗口重新显示时</summary>
    public void OnShown()
    {
        if (!_loadedOnce || RefreshOnDataChange) _ = Refresh();
    }

    public void OnDataChanged()
    {
        if (!RefreshOnDataChange) return;
        _debounce.Stop();
        _debounce.Start();
    }

    /// <summary>拉数据并重画。拉到的东西和上次完全一样就不重画（免得展开的折叠块、选中的文字被重置）</summary>
    protected abstract Task Load();

    public async Task Refresh(bool force = false)
    {
        if (force) _lastJson = null;
        if (_loading)
        {
            _again = true;
            return;
        }
        _loading = true;
        try
        {
            do
            {
                _again = false;
                try
                {
                    await Load();
                    _loadedOnce = true;
                }
                catch (Exception ex)
                {
                    _lastJson = null;
                    ShowError(ex);
                }
            } while (_again);
        }
        finally
        {
            _loading = false;
        }
    }

    /// <summary>和上次一样就返回 true（调用方跳过重画）</summary>
    protected bool Unchanged(object data)
    {
        var json = JsonSerializer.Serialize(data, Json.Options);
        if (json == _lastJson) return true;
        _lastJson = json;
        return false;
    }

    /// <summary>开始重画：清空内容和计时器</summary>
    protected void Begin()
    {
        Body.Children.Clear();
        Tickers.Clear();
    }

    protected void Add(UIElement? e)
    {
        if (e is null) return;
        // 页面的第一段上面没有别的内容，不用留分组的空
        if (e is FrameworkElement { Margin.Top: > 0 } fe && Body.Children.All(c => c.Visibility == Visibility.Collapsed))
            fe.Margin = new Thickness(fe.Margin.Left, 0, fe.Margin.Right, fe.Margin.Bottom);
        Body.Children.Add(e);
    }

    private void ShowError(Exception ex)
    {
        Begin();
        var message = ex is BridgeException be ? be.Error.Message : ex.Message;
        var bar = new InfoBar
        {
            Severity = Svc.State == LinkState.Connected ? InfoBarSeverity.Warning : InfoBarSeverity.Informational,
            Title = Svc.State == LinkState.Connected ? "这一页没能加载" : "还没连上 Chorus",
            Message = message,
            IsOpen = true,
            IsClosable = false,
        };
        var retry = new Button { Content = "重新加载" };
        retry.Click += (_, _) => _ = Refresh(force: true);
        bar.ActionButton = retry;
        Add(bar);
    }
}
