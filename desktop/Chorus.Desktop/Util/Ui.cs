using Chorus.Desktop.Models;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Windows.ApplicationModel.DataTransfer;

namespace Chorus.Desktop;

// 页面都用代码拼：这里是拼界面用的小积木。颜色一律走 App.xaml 里带 ThemeResource 的样式，换主题时自动跟着变。
internal static class Ui
{
    public static Style S(string key) => (Style)Application.Current.Resources[key];

    public static TextBlock Text(string text, string? style = null, bool wrap = true, bool select = false, int maxLines = 0)
    {
        var t = new TextBlock
        {
            Text = text,
            TextWrapping = wrap ? TextWrapping.Wrap : TextWrapping.NoWrap,
            TextTrimming = wrap && maxLines == 0 ? TextTrimming.None : TextTrimming.CharacterEllipsis,
            IsTextSelectionEnabled = select,
        };
        if (style is not null) t.Style = S(style);
        if (maxLines > 0) t.MaxLines = maxLines;
        return t;
    }

    public static TextBlock Strong(string text, bool wrap = true) => Text(text, "BodyStrongTextBlockStyle", wrap);

    public static TextBlock Mono(string text, bool select = true)
    {
        var t = new TextBlock { Text = text, Style = S("MonoText"), IsTextSelectionEnabled = select };
        return t;
    }

    public static FrameworkElement SectionHeader(string text, string? note = null, UIElement? right = null)
    {
        var row = H(8, Text(text, "BodyStrongTextBlockStyle", wrap: false));
        if (note is not null) row.Children.Add(new TextBlock { Text = note, Style = S("CaptionSecondary"), VerticalAlignment = VerticalAlignment.Center });
        var g = Split(row, right);
        g.Margin = new Thickness(2, 14, 2, 2);
        return g;
    }

    /// <summary>一张卡片里放多行，行间细线分隔</summary>
    public static Border Group(IEnumerable<UIElement> rows)
    {
        var panel = new StackPanel();
        foreach (var r in rows)
        {
            if (panel.Children.Count > 0) panel.Children.Add(new Rectangle { Style = S("Divider") });
            panel.Children.Add(r);
        }
        return new Border { Style = S("GroupStyle"), Child = panel };
    }

    public static Border Group(params UIElement[] rows) => Group((IEnumerable<UIElement>)rows);

    /// <summary>列表里的一行；给了 onClick 就整行可点（悬停变亮）</summary>
    public static FrameworkElement Row(UIElement content, Action? onClick = null, string? tooltip = null)
    {
        FrameworkElement row;
        if (onClick is null)
        {
            row = new Border { Padding = new Thickness(14, 10, 14, 10), Child = content };
        }
        else
        {
            var b = new Button { Style = S("ListRowButtonStyle"), Content = content };
            b.Click += (_, _) => onClick();
            row = b;
        }
        if (tooltip is not null) ToolTipService.SetToolTip(row, tooltip);
        return row;
    }

    /// <summary>一排数字：一张卡片里横向排开，竖线分隔</summary>
    public static Border StatStrip(params (string Label, string Value, string? Note, Tone? Tone)[] items)
    {
        var g = new Grid();
        var col = 0;
        foreach (var (label, value, note, tone) in items)
        {
            if (col > 0)
            {
                g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1) });
                var line = new Rectangle { Style = S("Divider"), Height = double.NaN, Width = 1, Margin = new Thickness(0, 10, 0, 10) };
                Grid.SetColumn(line, col++);
                g.Children.Add(line);
            }
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var head = H(6, Text(label, "CaptionSecondary", wrap: false));
            if (tone is not null) head.Children.Insert(0, Dot(tone.Value, 6));
            var cell = V(2, head, new TextBlock { Text = value, FontSize = 18, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis, TextWrapping = TextWrapping.NoWrap });
            cell.Padding = new Thickness(14, 9, 10, 9);
            if (note is not null) ToolTipService.SetToolTip(cell, note);
            Grid.SetColumn(cell, col++);
            g.Children.Add(cell);
        }
        return new Border { Style = S("GroupStyle"), Child = g };
    }

    /// <summary>「处理办法 ▾」：点开是一组可复制的终端命令</summary>
    public static Button CommandsButton(string label, IEnumerable<CommandAction> actions)
    {
        var list = CommandList(actions);
        list.Width = 500;
        var flyout = new Flyout
        {
            Content = new ScrollViewer { Content = list, MaxHeight = 460, HorizontalScrollMode = ScrollMode.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Padding = new Thickness(0, 0, 8, 0) },
            Placement = Microsoft.UI.Xaml.Controls.Primitives.FlyoutPlacementMode.BottomEdgeAlignedRight,
        };
        var presenter = new Style(typeof(FlyoutPresenter));
        presenter.Setters.Add(new Setter(FrameworkElement.MaxWidthProperty, 600.0));
        flyout.FlyoutPresenterStyle = presenter;
        var b = new DropDownButton { Content = label, Flyout = flyout };
        ToolTipService.SetToolTip(b, "复制命令，到终端里粘贴执行");
        return b;
    }

    public static StackPanel H(double spacing, params UIElement?[] children)
    {
        var p = new StackPanel { Orientation = Orientation.Horizontal, Spacing = spacing };
        foreach (var c in children)
        {
            if (c is FrameworkElement fe && fe.VerticalAlignment == VerticalAlignment.Stretch) fe.VerticalAlignment = VerticalAlignment.Center;
            if (c is not null) p.Children.Add(c);
        }
        return p;
    }

    public static StackPanel V(double spacing, params UIElement?[] children)
    {
        var p = new StackPanel { Spacing = spacing };
        foreach (var c in children)
            if (c is not null) p.Children.Add(c);
        return p;
    }

    /// <summary>左边占满、右边按内容宽度</summary>
    public static Grid Split(UIElement left, UIElement? right, double gap = 12)
    {
        var g = new Grid { ColumnSpacing = gap };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        g.Children.Add(left);
        if (right is not null)
        {
            Grid.SetColumn((FrameworkElement)right, 1);
            if (right is FrameworkElement fe) fe.VerticalAlignment = VerticalAlignment.Center;
            g.Children.Add(right);
        }
        return g;
    }

    /// <summary>页头：标题在左、操作按钮在右；宽度不够让标题至少留 minLeft 时，按钮整体换到标题下方，避免标题被挤成一字一行。</summary>
    public static Grid Header(UIElement left, FrameworkElement right, double minLeft = 280, double gap = 12)
    {
        var g = new Grid { ColumnSpacing = gap, RowSpacing = 0 };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        g.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        g.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        g.Children.Add(left);
        g.Children.Add(right);

        bool? stacked = null;
        void Apply(bool stack)
        {
            if (stacked == stack) return;
            stacked = stack;
            Grid.SetRow(right, stack ? 1 : 0);
            Grid.SetColumn(right, stack ? 0 : 1);
            right.HorizontalAlignment = HorizontalAlignment.Left;
            right.VerticalAlignment = stack ? VerticalAlignment.Top : VerticalAlignment.Center;
            g.ColumnSpacing = stack ? 0 : gap;
            g.RowSpacing = stack ? 10 : 0;
        }
        Apply(false);
        g.SizeChanged += (_, e) =>
        {
            right.Measure(new Windows.Foundation.Size(double.PositiveInfinity, double.PositiveInfinity));
            Apply(e.NewSize.Width - right.DesiredSize.Width - gap < minLeft);
        };
        return g;
    }

    /// <summary>左边一个图标，右边内容</summary>
    public static Grid WithIcon(UIElement icon, UIElement body, double gap = 12)
    {
        var g = new Grid { ColumnSpacing = gap };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        if (icon is FrameworkElement fi)
        {
            fi.VerticalAlignment = VerticalAlignment.Top;
            fi.Margin = new Thickness(0, 2, 0, 0);
        }
        g.Children.Add(icon);
        Grid.SetColumn((FrameworkElement)body, 1);
        g.Children.Add(body);
        return g;
    }

    public static FontIcon Icon(string glyph, string? style = "IconSecondary", double size = 16)
    {
        var i = new FontIcon { Glyph = glyph };
        if (style is not null) i.Style = S(style);
        i.FontSize = size;
        return i;
    }

    public static string ToneName(Tone tone) => tone switch
    {
        Tone.Accent => "Accent",
        Tone.Success => "Success",
        Tone.Caution => "Caution",
        Tone.Critical => "Critical",
        _ => "Neutral",
    };

    public static Ellipse Dot(Tone tone, double size = 8) => new() { Width = size, Height = size, Style = S("Dot" + ToneName(tone)), VerticalAlignment = VerticalAlignment.Center };

    public static Border Badge(string text, Tone tone)
    {
        var label = new TextBlock { Text = text, Style = S("CaptionTextBlockStyle"), VerticalAlignment = VerticalAlignment.Center };
        return new Border
        {
            Style = S("Badge" + ToneName(tone)),
            VerticalAlignment = VerticalAlignment.Center,
            Child = H(6, Dot(tone, 6), label),
        };
    }

    public static Border Card(UIElement child, Thickness? padding = null)
    {
        var b = new Border { Style = S("CardStyle"), Child = child };
        if (padding is not null) b.Padding = padding.Value;
        return b;
    }

    public static Button RowButton(UIElement content, Action onClick, string? tooltip = null)
    {
        var b = new Button { Style = S("RowButtonStyle"), Content = content };
        b.Click += (_, _) => onClick();
        if (tooltip is not null) ToolTipService.SetToolTip(b, tooltip);
        return b;
    }

    /// <summary>行尾的小箭头：表示点进去还有详情</summary>
    public static FontIcon Chevron() => Icon("", "IconSecondary", 12);

    public static void Copy(string text)
    {
        var dp = new DataPackage();
        dp.SetText(text);
        Clipboard.SetContent(dp);
        Clipboard.Flush();
    }

    public static Button CopyButton(string command, string label = "复制")
    {
        var content = H(6, Icon("", null, 14), new TextBlock { Text = label });
        var b = new Button { Content = content, VerticalAlignment = VerticalAlignment.Center };
        ToolTipService.SetToolTip(b, "复制命令，到终端里粘贴执行");
        b.Click += (_, _) =>
        {
            Copy(command);
            b.Content = H(6, Icon("", "IconSuccess", 14), new TextBlock { Text = "已复制" });
            var timer = b.DispatcherQueue.CreateTimer();
            timer.Interval = TimeSpan.FromSeconds(1.6);
            timer.IsRepeating = false;
            timer.Tick += (_, _) => b.Content = H(6, Icon("", null, 14), new TextBlock { Text = label });
            timer.Start();
        };
        return b;
    }

    public static Border Code(string text, int maxLines = 0)
    {
        var t = Mono(text);
        if (maxLines > 0)
        {
            t.MaxLines = maxLines;
            t.TextTrimming = TextTrimming.CharacterEllipsis;
        }
        return new Border { Style = S("CodeBlock"), Child = t };
    }

    /// <summary>一条终端命令：说明、命令原文、复制按钮。面板自己从不执行它</summary>
    public static FrameworkElement CommandRow(CommandAction a)
    {
        var head = V(2, Text(a.Label, "BodyStrongTextBlockStyle"));
        if (!string.IsNullOrEmpty(a.Hint)) head.Children.Add(Text(a.Hint!, "CaptionSecondary"));
        return V(6, Split(head, CopyButton(a.Command)), Code(a.Command));
    }

    public static StackPanel CommandList(IEnumerable<CommandAction> actions)
    {
        var p = V(14);
        foreach (var a in actions) p.Children.Add(CommandRow(a));
        return p;
    }

    public static Expander Expander(string key, object header, UIElement content, Dictionary<string, bool> state, bool defaultOpen = false)
    {
        var e = new Expander
        {
            Header = header,
            Content = content,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            IsExpanded = state.TryGetValue(key, out var open) ? open : defaultOpen,
        };
        e.Expanding += (_, _) => state[key] = true;
        e.Collapsed += (_, _) => state[key] = false;
        return e;
    }

    /// <summary>两列的「名称 — 值」表</summary>
    public static Grid KeyValues(IEnumerable<(string Key, string Value)> pairs, double keyWidth = 96)
    {
        var g = new Grid { ColumnSpacing = 12, RowSpacing = 6 };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(keyWidth) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        var row = 0;
        foreach (var (k, v) in pairs)
        {
            g.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            var kt = Text(k, "SecondaryText");
            var vt = Text(v, null, wrap: true, select: true);
            Grid.SetRow(kt, row);
            Grid.SetRow(vt, row);
            Grid.SetColumn(vt, 1);
            g.Children.Add(kt);
            g.Children.Add(vt);
            row++;
        }
        return g;
    }

    public static FrameworkElement Empty(string glyph, string text, string? sub = null)
    {
        var body = V(2, Text(text, "BodyStrongTextBlockStyle"));
        if (sub is not null) body.Children.Add(Text(sub, "SecondaryText"));
        return Card(WithIcon(Icon(glyph, "IconSecondary", 20), body), new Thickness(16, 14, 16, 14));
    }

    /// <summary>数字卡片：大数字 + 小标题</summary>
    public static Border Stat(string label, string value, string? sub = null, Tone? tone = null)
    {
        var big = new TextBlock { Text = value, Style = S("SubtitleTextBlockStyle") };
        var v = V(2, Text(label, "CaptionSecondary"), big);
        if (sub is not null) v.Children.Add(Text(sub, "CaptionTertiary"));
        if (tone is not null) v.Children.Insert(0, Dot(tone.Value, 6));
        return Card(v, new Thickness(14, 10, 14, 10));
    }

    /// <summary>一行等宽的格子（数字卡片用）；窄窗口时自动换行</summary>
    public static FrameworkElement Tiles(double minWidth, params UIElement[] tiles)
    {
        var g = new VariableSizedWrapGrid { Orientation = Orientation.Horizontal, ItemWidth = minWidth, ItemHeight = double.NaN };
        foreach (var t in tiles)
        {
            if (t is FrameworkElement fe) fe.Margin = new Thickness(0, 0, 8, 8);
            g.Children.Add(t);
        }
        return g;
    }

    /// <summary>横向比例条</summary>
    public static FrameworkElement Bar(double fraction, Tone tone, double height = 6)
    {
        fraction = Math.Clamp(double.IsNaN(fraction) ? 0 : fraction, 0, 1);
        var g = new Grid { Height = height };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(Math.Max(fraction, 0.0001), GridUnitType.Star) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(Math.Max(1 - fraction, 0.0001), GridUnitType.Star) });
        var track = new Border { Style = S("BarTrack") };
        Grid.SetColumnSpan(track, 2);
        g.Children.Add(track);
        if (fraction > 0)
        {
            var fill = new Rectangle { Style = S("Stripe" + (tone == Tone.Critical ? "Critical" : tone == Tone.Caution ? "Caution" : "Accent")), RadiusX = height / 2, RadiusY = height / 2 };
            g.Children.Add(fill);
        }
        return g;
    }

    public static string VendorSuffix(string? vendor) => vendor switch
    {
        "codex" or "ChatGPT Work" => "Codex",
        "claude" or "Claude Cowork" => "Claude",
        "agy" => "Agy",
        _ => "Accent",
    };

    public static string VendorStripeKey(string? vendor) => "Stripe" + VendorSuffix(vendor);

    public static Ellipse VendorDot(string? vendor, double size = 8) => new()
    {
        Width = size,
        Height = size,
        Style = S("Dot" + VendorSuffix(vendor)),
        VerticalAlignment = VerticalAlignment.Center,
    };

    public static Border VendorPill(string vendor, string? label = null)
    {
        var suffix = VendorSuffix(vendor);
        var text = new TextBlock
        {
            Text = label ?? Fmt.Vendor(vendor),
            Style = S(suffix == "Accent" ? "CaptionTextBlockStyle" : "Text" + suffix),
            VerticalAlignment = VerticalAlignment.Center,
        };
        return new Border
        {
            Style = S(suffix == "Accent" ? "BadgeAccent" : "Pill" + suffix),
            VerticalAlignment = VerticalAlignment.Center,
            Child = H(5, VendorDot(vendor, 6), text),
        };
    }

    public static Tone QuotaTone(double usedPercent) =>
        usedPercent >= 85 ? Tone.Critical : usedPercent >= 65 ? Tone.Caution : Tone.Accent;

    /// <summary>带水位阈值警示色的额度条：&lt;65% 走厂商/主色，65%–84% 橙色警告，≥85% 红色危急</summary>
    public static FrameworkElement QuotaBar(double usedPercent, string? vendor = null, double height = 6)
    {
        var fraction = Math.Clamp(double.IsNaN(usedPercent) ? 0 : usedPercent / 100.0, 0, 1);
        var g = new Grid { Height = height };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(Math.Max(fraction, 0.0001), GridUnitType.Star) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(Math.Max(1 - fraction, 0.0001), GridUnitType.Star) });
        var track = new Border { Style = S("BarTrack") };
        Grid.SetColumnSpan(track, 2);
        g.Children.Add(track);
        if (fraction > 0)
        {
            var styleKey = usedPercent >= 85 ? "StripeCritical" : usedPercent >= 65 ? "StripeCaution" : VendorStripeKey(vendor);
            var fill = new Rectangle { Style = S(styleKey), RadiusX = height / 2, RadiusY = height / 2 };
            g.Children.Add(fill);
        }
        return g;
    }

    /// <summary>行内混排：普通字 + 加粗字</summary>
    public static TextBlock Rich(params (string Text, bool Bold)[] runs)
    {
        var t = new TextBlock { TextWrapping = TextWrapping.Wrap };
        foreach (var (text, bold) in runs)
        {
            var r = new Run { Text = text };
            if (bold) r.FontWeight = FontWeights.SemiBold;
            t.Inlines.Add(r);
        }
        return t;
    }

    public static TextBlock Caption(string text, bool wrap = true) => Text(text, "CaptionSecondary", wrap);

    /// <summary>「d12 · Codex · 写」这种一行元信息</summary>
    public static string Meta(params string?[] parts) => string.Join(" · ", parts.Where(p => !string.IsNullOrEmpty(p)));
}
