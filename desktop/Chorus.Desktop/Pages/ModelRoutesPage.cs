using Chorus.Desktop.Models;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Chorus.Desktop.Pages;

internal sealed class ModelRoutesPage : PageBase
{
    private static readonly (string Key, string Label, string Badge, string Description, string UsageHint)[] Tiers =
    [
        ("quick", "快速", "--tier quick", "查文件、提取信息、跑已有检查。优先低延迟与低 effort。", "例：chorus dispatch <task> --tier quick --mode read"),
        ("balanced", "常规", "--tier balanced", "日常编码、功能改动和代码审查。从中等 effort 起步。", "例：chorus dispatch <task> --tier balanced --mode write"),
        ("deep", "深入", "--tier deep", "复杂调试、跨模块重构和高风险审查。留足推理预算。", "例：chorus dispatch <task> --tier deep --mode write"),
    ];

    private const string CustomTag = "__custom__";

    private readonly Border _dirtyBadge;
    private readonly Button _revertBtn;
    private readonly Button _saveBtn;
    private readonly InfoBar _banner;
    private readonly Dictionary<string, TierEditor> _editors = new();
    private Dictionary<string, ModelRoute> _savedRoutes = new();
    private bool _hydrating;
    private readonly DispatcherTimer _hydrateTimer = new() { Interval = TimeSpan.FromSeconds(2.5) };
    private readonly Border _quotaHost = new();

    protected override bool RefreshOnDataChange => false;

    public ModelRoutesPage() : base("模型分配")
    {
        SetSubtitle("仅用于 Chorus 派遣档位，不改动各家原生聊天设置");

        _dirtyBadge = Ui.Badge("有未保存修改", Tone.Caution);
        _dirtyBadge.Visibility = Visibility.Collapsed;

        _revertBtn = new Button { Content = "还原", Visibility = Visibility.Collapsed };
        _revertBtn.Click += (_, _) => _ = Refresh(force: true);

        _saveBtn = new Button { Content = "保存分配", Style = Ui.S("AccentButtonStyle"), IsEnabled = false };
        _saveBtn.Click += async (_, _) => await SaveRoutesAsync();

        HeaderRight.Children.Add(_dirtyBadge);
        HeaderRight.Children.Add(_revertBtn);
        HeaderRight.Children.Add(_saveBtn);
        UpdateHeaderVisibility();

        _banner = new InfoBar
        {
            IsOpen = false,
            IsClosable = true,
            Margin = new Thickness(0, 0, 0, 4),
        };
        _hydrateTimer.Tick += async (_, _) =>
        {
            if (HasChanges())
            {
                // 用户已经开始编辑，只静默更新顶部额度条，绝不覆盖表单输入
                try
                {
                    var pq = await Svc.Call<ProviderQuotasView>("providerQuotas");
                    _quotaHost.Child = UsagePage.ProviderQuotaStrip(pq.Providers, compact: true);
                    if (!pq.Providers.Any(p => p.Status == "loading")) _hydrateTimer.Stop();
                }
                catch { }
                return;
            }
            await Refresh(force: true);
        };
        Unloaded += (_, _) => _hydrateTimer.Stop();
    }

    protected override async Task Load()
    {
        var configTask = Svc.Call<ModelRoutes>("modelRoutes");
        var usageTask = Svc.Call<NativeUsageReport>("nativeUsage", new { days = 90 });
        await Task.WhenAll(configTask, usageTask);
        var config = configTask.Result;
        var recent = usageTask.Result;

        _savedRoutes = config.Routes.ToDictionary(
            kv => kv.Key,
            kv => new ModelRoute { Vendor = kv.Value.Vendor, Model = kv.Value.Model, Effort = kv.Value.Effort });

        _editors.Clear();
        _hydrating = true;
        try
        {
            Begin();
            Add(_banner);

            // 1. 顶部常驻三端额度水位条：选模型前先看各家谁更紧
            var refreshQuotas = new Button { Content = Ui.H(6, Ui.Icon("\uE72C", null, 12), new TextBlock { Text = "刷新额度", FontSize = 12 }), Padding = new Thickness(8, 3, 8, 3) };
            refreshQuotas.Click += async (_, _) =>
            {
                refreshQuotas.IsEnabled = false;
                try
                {
                    await Svc.Call<ProviderQuotasView>("providerQuotas", new { force = true });
                    await Refresh(force: true);
                }
                catch { }
                finally { refreshQuotas.IsEnabled = true; }
            };
            var quotaHeader = Ui.SectionHeader("各家当前额度水位", "≥65% 标橙 · ≥85% 标红", refreshQuotas);
            quotaHeader.Margin = new Thickness(2, 4, 2, 2);
            Add(quotaHeader);
            _quotaHost.Child = UsagePage.ProviderQuotaStrip(recent.ProviderQuotas, compact: true);
            Add(_quotaHost);

            // 2. 三档位配置卡片
            var tierHeader = Ui.SectionHeader("派遣档位配置", "命令行 --tier quick|balanced|deep 或「工作台」直接派活");
            tierHeader.Margin = new Thickness(2, 10, 2, 2);
            Add(tierHeader);

            foreach (var (key, label, badge, description, usageHint) in Tiers)
            {
                var route = config.Routes.TryGetValue(key, out var r)
                    ? r
                    : new ModelRoute { Vendor = "codex", Model = "", Effort = "" };

                var editor = BuildTierEditor(key, label, badge, description, usageHint, route, config, recent);
                _editors[key] = editor;
                Add(editor.Card);
            }
        }
        finally
        {
            _hydrating = false;
        }
        UpdateDirtyState();
        if (recent.Indexing || recent.ProviderQuotas.Any(p => p.Status == "loading")) _hydrateTimer.Start();
        else _hydrateTimer.Stop();
    }

    private TierEditor BuildTierEditor(
        string key,
        string label,
        string tierFlag,
        string description,
        string usageHint,
        ModelRoute route,
        ModelRoutes config,
        NativeUsageReport recent)
    {
        var agent = UsagePage.Picker($"{label} Agent", UsagePage.Agents, route.Vendor);
        agent.Header = "Agent";
        agent.HorizontalAlignment = HorizontalAlignment.Stretch;

        var modelPicker = new ComboBox
        {
            Header = "模型（含近 90 天本机均耗）",
            HorizontalAlignment = HorizontalAlignment.Stretch,
            MaxDropDownHeight = 280,
        };
        AutomationProperties.SetName(modelPicker, $"{label} 模型");

        var customModel = new TextBox
        {
            PlaceholderText = "输入自定义模型名（如 gpt-6.2-sol）",
            Visibility = Visibility.Collapsed,
            Margin = new Thickness(0, 6, 0, 0),
        };
        AutomationProperties.SetName(customModel, $"{label} 自定义模型");

        var effort = UsagePage.Picker($"{label} effort", [], "");
        effort.Header = "推理 Effort";
        effort.HorizontalAlignment = HorizontalAlignment.Stretch;

        var sampleText = Ui.Caption("");

        string CurrentModel()
        {
            var tag = UsagePage.Selected(modelPicker);
            return tag == CustomTag ? customModel.Text.Trim() : tag;
        }

        void UpdateSample()
        {
            var vendor = UsagePage.Selected(agent);
            var selectedModel = CurrentModel();
            var selectedEffort = UsagePage.Selected(effort);

            if (string.IsNullOrEmpty(selectedModel))
            {
                var allVendor = recent.Models.Where(m => m.Vendor == vendor).ToList();
                var totalReq = allVendor.Sum(e => e.Requests);
                sampleText.Text = totalReq > 0
                    ? $"使用 {Fmt.Vendor(vendor)} 自身默认模型 · 近 90 天该 Agent 共 {totalReq:N0} 条调用，均耗 {Fmt.Tokens(allVendor.Sum(e => e.Tokens) / totalReq)} token / 条"
                    : $"使用 {Fmt.Vendor(vendor)} 自身默认模型 · 暂未采集到本机 90 天样本";
                return;
            }

            var exact = recent.Models.Where(m =>
                m.Vendor == vendor &&
                string.Equals(m.Model, selectedModel, StringComparison.OrdinalIgnoreCase) &&
                (selectedEffort == "" || string.Equals(m.Effort, selectedEffort, StringComparison.OrdinalIgnoreCase))).ToList();
            var req = exact.Sum(e => e.Requests);
            if (req > 0)
            {
                sampleText.Text = $"本机近 90 天样本 · {req:N0} 条 · 均耗 {Fmt.Tokens(exact.Sum(e => e.Tokens) / req)} token / 条";
                return;
            }
            var sameModel = recent.Models.Where(m =>
                m.Vendor == vendor &&
                string.Equals(m.Model, selectedModel, StringComparison.OrdinalIgnoreCase)).ToList();
            var modelReq = sameModel.Sum(e => e.Requests);
            sampleText.Text = modelReq > 0
                ? $"该 effort 暂无样本；{selectedModel} 全 effort 近 90 天 {modelReq:N0} 条，均耗 {Fmt.Tokens(sameModel.Sum(e => e.Tokens) / modelReq)} token / 条"
                : "该模型暂无本机近 90 天用量样本（保存后仍可用于派遣）";
        }

        void PopulateModels(string vendor, string targetModel)
        {
            modelPicker.Items.Clear();

            var vendorModels = recent.Models
                .Where(m => m.Vendor == vendor && !string.IsNullOrWhiteSpace(m.Model))
                .GroupBy(m => m.Model!, StringComparer.OrdinalIgnoreCase)
                .ToDictionary(
                    g => g.Key,
                    g => (Requests: g.Sum(x => x.Requests), AvgTokens: g.Sum(x => x.Tokens) / Math.Max(1, g.Sum(x => x.Requests))),
                    StringComparer.OrdinalIgnoreCase);

            var observed = recent.Observed.TryGetValue(vendor, out var list) ? list : [];
            var candidates = observed
                .Concat(vendorModels.Keys)
                .Where(m => !string.IsNullOrWhiteSpace(m))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .OrderByDescending(m => vendorModels.TryGetValue(m, out var stat) ? stat.Requests : 0)
                .ThenBy(m => m, StringComparer.OrdinalIgnoreCase)
                .ToList();

            var defaultItem = new ComboBoxItem { Content = "随 Agent 默认（使用 CLI 默认模型）", Tag = "" };
            modelPicker.Items.Add(defaultItem);

            ComboBoxItem? matched = string.IsNullOrEmpty(targetModel) ? defaultItem : null;
            foreach (var name in candidates)
            {
                var labelText = vendorModels.TryGetValue(name, out var stat) && stat.Requests > 0
                    ? $"{name}   ·   均耗 {Fmt.Tokens(stat.AvgTokens)}/条（{stat.Requests:N0} 条）"
                    : name;
                var item = new ComboBoxItem { Content = labelText, Tag = name };
                modelPicker.Items.Add(item);
                if (string.Equals(name, targetModel, StringComparison.OrdinalIgnoreCase)) matched = item;
            }

            var customItem = new ComboBoxItem { Content = "手动输入其他模型名…", Tag = CustomTag };
            modelPicker.Items.Add(customItem);

            if (matched is not null)
            {
                modelPicker.SelectedItem = matched;
                customModel.Visibility = Visibility.Collapsed;
                customModel.Text = "";
            }
            else
            {
                modelPicker.SelectedItem = customItem;
                customModel.Text = targetModel;
                customModel.Visibility = Visibility.Visible;
            }
        }

        void PopulateEfforts(string vendor, string targetEffort)
        {
            effort.Items.Clear();
            var defaultLevel = new ComboBoxItem { Content = "随 Agent 默认", Tag = "" };
            effort.Items.Add(defaultLevel);
            effort.SelectedItem = defaultLevel;
            if (config.Efforts.TryGetValue(vendor, out var levels))
            {
                foreach (var name in levels)
                {
                    var item = new ComboBoxItem { Content = name, Tag = name };
                    effort.Items.Add(item);
                    if (name == targetEffort) effort.SelectedItem = item;
                }
            }
        }

        PopulateModels(route.Vendor, route.Model);
        PopulateEfforts(route.Vendor, route.Effort);
        UpdateSample();

        agent.SelectionChanged += (_, _) =>
        {
            if (_hydrating) return;
            var vendor = UsagePage.Selected(agent);
            var prevEffort = UsagePage.Selected(effort);
            _hydrating = true;
            try
            {
                PopulateModels(vendor, "");
                PopulateEfforts(vendor, prevEffort);
            }
            finally { _hydrating = false; }
            UpdateSample();
            UpdateDirtyState();
        };

        modelPicker.SelectionChanged += (_, _) =>
        {
            if (_hydrating) return;
            var isCustom = UsagePage.Selected(modelPicker) == CustomTag;
            customModel.Visibility = isCustom ? Visibility.Visible : Visibility.Collapsed;
            if (isCustom) customModel.Focus(FocusState.Programmatic);
            UpdateSample();
            UpdateDirtyState();
        };

        customModel.TextChanged += (_, _) =>
        {
            if (_hydrating) return;
            UpdateSample();
            UpdateDirtyState();
        };

        effort.SelectionChanged += (_, _) =>
        {
            if (_hydrating) return;
            UpdateSample();
            UpdateDirtyState();
        };

        var controls = new Grid { ColumnSpacing = 10 };
        controls.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(140) });
        controls.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        controls.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(136) });
        controls.Children.Add(agent);
        var modelStack = Ui.V(0, modelPicker, customModel);
        Grid.SetColumn(modelStack, 1);
        controls.Children.Add(modelStack);
        Grid.SetColumn(effort, 2);
        controls.Children.Add(effort);

        var titleRow = new Grid { ColumnSpacing = 8 };
        titleRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        titleRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        var titleLeft = Ui.H(8, Ui.Strong(label, wrap: false), Ui.Badge(tierFlag, Tone.Neutral));
        var descText = Ui.Caption(description, wrap: true);
        descText.VerticalAlignment = VerticalAlignment.Center;
        titleRow.Children.Add(titleLeft);
        Grid.SetColumn(descText, 1);
        titleRow.Children.Add(descText);
        ToolTipService.SetToolTip(titleRow, usageHint);

        var row = new Border { Padding = new Thickness(12, 8, 12, 8), Child = Ui.V(6, titleRow, controls, sampleText) };
        var card = Ui.Group(row);
        return new TierEditor(card, () => new ModelRoute
        {
            Vendor = UsagePage.Selected(agent),
            Model = CurrentModel(),
            Effort = UsagePage.Selected(effort),
        });
    }

    private bool HasChanges()
    {
        foreach (var (key, editor) in _editors)
        {
            var cur = editor.Read();
            if (!_savedRoutes.TryGetValue(key, out var orig)) return true;
            if (cur.Vendor != orig.Vendor || cur.Model != orig.Model || cur.Effort != orig.Effort) return true;
        }
        return false;
    }

    private void UpdateDirtyState()
    {
        var dirty = HasChanges();
        _dirtyBadge.Visibility = dirty ? Visibility.Visible : Visibility.Collapsed;
        _revertBtn.Visibility = dirty ? Visibility.Visible : Visibility.Collapsed;
        _saveBtn.IsEnabled = dirty;
        _saveBtn.Content = dirty ? "保存分配" : "已保存";
    }

    private async Task SaveRoutesAsync()
    {
        _saveBtn.IsEnabled = false;
        _saveBtn.Content = "保存中…";
        try
        {
            var routes = _editors.ToDictionary(kv => kv.Key, kv =>
            {
                var r = kv.Value.Read();
                return new { vendor = r.Vendor, model = r.Model, effort = r.Effort };
            });
            await Svc.Call<object>("updateModelRoutes", new { routes });
            foreach (var (k, ed) in _editors) _savedRoutes[k] = ed.Read();

            var goDispatch = new Button { Content = "去工作台派活 →", Style = Ui.S("AccentButtonStyle") };
            goDispatch.Click += (_, _) => App.Instance.Window?.GoTo("workspace");

            _banner.Severity = InfoBarSeverity.Success;
            _banner.Title = "已保存模型分配（仅用于 Chorus 派遣）";
            _banner.Message = "不会修改 Codex、Claude Code 或 Antigravity 的原生设置。下次用 --tier 或在工作台选档位派活时生效。";
            _banner.ActionButton = goDispatch;
            _banner.IsOpen = true;

            App.Instance.Window?.RefreshStatusBar();
            UpdateDirtyState();
        }
        catch (Exception error)
        {
            _banner.Severity = InfoBarSeverity.Error;
            _banner.Title = "保存失败";
            _banner.Message = error is BridgeException be ? be.Error.Message : error.Message;
            _banner.ActionButton = null;
            _banner.IsOpen = true;
            UpdateDirtyState();
        }
    }

    private sealed record TierEditor(FrameworkElement Card, Func<ModelRoute> Read);
}
