import { BRAND, BRAND_LIGHT, PRIMARY, ANTD_V5_BOX_SHADOW_TERTIARY } from './antd.ts';

// Primary button text/icon colour on the green fill — pure black, dark-mode
// only (antd.ts's light theme uses 'var(--btn-primary-text)' for the same
// role instead). Not a --accent derivative, so no matching export there.
const BRAND_TEXT = '#000000';

// Keep in sync with --font-sans (see config/antd.ts). Ant components otherwise
// fall back to the default system font stack instead of Mona Sans.
const FONT_SANS =
  "'Mona Sans Variable', 'Mona Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

const darkTheme = {
  token: {
    colorPrimary: BRAND,
    fontFamily: FONT_SANS,
    // Literal, not var(--btn-text)/var(--btn-bg): seed tokens. antd derives
    // its fill, hover, disabled and split colours from them and cannot parse
    // a var(), so every one of those would derive from black.
    colorTextBase: '#e5e5e5', // --btn-text
    colorBgBase: '#262626', // --btn-bg
    colorBgContainer: 'var(--cm-antd-neutral-900)',
    colorBgElevated: 'var(--btn-bg)',
    colorBgLayout: 'var(--cm-antd-neutral-950)',
    colorBorder: 'var(--btn-border)',
    colorBorderSecondary: 'var(--btn-bg)',
    colorText: 'var(--btn-text)',
    colorTextSecondary: 'var(--cm-antd-neutral-400)',
    colorTextTertiary: 'var(--cm-antd-neutral-500)',
    colorTextQuaternary: 'var(--cm-antd-neutral-600)',
    // See config/antd.ts: links are ink, green is reserved for primary actions.
    // Literal, not var(--ink-1) etc.: confirmed live (getComputedStyle on
    // --ant-color-link) that antd always runs colorLink through its own
    // color-ramp derivation, which fails silently on a var() string (renders
    // near-black). Every other field in this file passed the same live check.
    colorLink: '#d9dbe3', // --ink-1, dark
    colorLinkHover: '#f1f2f6', // --ink-0, dark
    colorLinkActive: '#f1f2f6',
    colorBgSolidActive: BRAND,
    colorSuccess: PRIMARY,
    // Same reason: colorWarning/-Error/-Info also go through color-ramp
    // derivation. Literal hex, resolved live from each token's current dark
    // value; --danger is the same literal in both modes.
    colorWarning: '#ffb86a', // --amber-ink, dark
    colorError: '#ff4d4f', // --danger
    colorInfo: '#a3b3ff', // --indigo-ink, dark
    // antd 6's dark algorithm derives its shadows from a white colorShadow (a
    // faint glow); black gives back antd 5's shadows. See config/antd.ts.
    colorShadow: '#000',
    boxShadowTertiary: ANTD_V5_BOX_SHADOW_TERTIARY,
    // antd 6 borders disabled inputs with this (#686868 on dark), where
    // antd 5 kept colorBorder: a disabled select stood out more than an
    // enabled one. Buttons set their own below.
    colorBorderDisabled: 'var(--btn-border)',
  },
  components: {
    Button: {
      algorithm: true,
      // See config/antd.ts: Button re-derives its own link colour. Literal,
      // not var() (same color-ramp-derivation reason as token.colorLink above).
      colorLink: '#d9dbe3',
      colorLinkHover: '#f1f2f6',
      colorLinkActive: '#f1f2f6',
      colorBgContainer: BRAND,
      colorText: BRAND_TEXT,
      colorBorder: BRAND,
      // Button's `algorithm: true` derives its real hover colour straight
      // from colorPrimary with antd's own lighten/darken, ignoring these
      // keys entirely (see config/antd.ts) — the real fix is antd.css's CSS
      // variable override, not a token here.
      colorBgContainerHover: BRAND_LIGHT,
      colorTextHover: BRAND_TEXT,
      colorBorderHover: BRAND_LIGHT,
      primaryColor: BRAND_TEXT,
      // Without this, a solid primary button's own text renders in
      // primaryColor (BRAND_TEXT, black — meant for type="text" buttons and
      // FloatButton's bright-lime launcher) on the dark green fill: black on
      // green, a real contrast bug. config/antd.ts's light theme already
      // sets this to counteract the same thing; dark never did.
      colorTextLightSolid: 'var(--btn-primary-text)',
      defaultHoverColor: BRAND_TEXT,
      defaultBg: 'var(--btn-bg)',
      defaultBorderColor: 'var(--btn-border)',
      defaultColor: 'var(--btn-text)',
      defaultHoverBg: 'var(--btn-border)',
      defaultHoverBorderColor: 'var(--cm-antd-neutral-600)',
      // A disabled button keeps colorBorder (green), as in antd 5; antd 6
      // borders it with colorBorderDisabled, which `algorithm` re-derives grey.
      colorBorderDisabled: BRAND,
      // `type="text"` buttons take their colour from colorText, which is
      // BRAND_TEXT (black, for text on the green fill) above. Without these
      // they render black on the dark surface.
      textTextColor: 'var(--btn-text)',
      textTextHoverColor: 'var(--cm-antd-neutral-100)',
      textTextActiveColor: 'var(--cm-antd-neutral-100)',
      // Remove box shadow
      primaryShadow: 'none',
      defaultShadow: 'none',
      dangerShadow: 'none',
    },
    Table: {
      // Aligned to the slate panel design tokens (--panel/--line) so the table
      // blends into its `bg-panel` card instead of reading as a flat neutral block.
      headerBg: 'var(--panel-tint)',
      headerColor: 'var(--ink-1)',
      headerSortActiveBg: 'var(--nav-hover)',
      headerSortHoverBg: 'var(--nav-hover)',
      bodySortBg: 'var(--panel)',
      rowSelectedBg: 'var(--nav-hover)',
      rowSelectedHoverBg: 'var(--line)',
      rowHoverBg: 'var(--panel-hover)',
      colorBgContainer: 'var(--panel)',
      colorText: 'var(--ink-1)',
      colorTextHeading: 'var(--ink-1)',
      borderColor: 'var(--line)',
      headerBorderRadius: 8,
    },
    Tabs: {
      colorText: 'var(--cm-antd-neutral-400)',
      colorTextActive: 'var(--btn-text)',
      colorPrimary: PRIMARY,
      colorPrimaryHover: PRIMARY,
      colorPrimaryActive: PRIMARY,
      colorBgContainer: 'transparent',
      itemColor: 'var(--cm-antd-neutral-400)',
      itemSelectedColor: PRIMARY,
      itemHoverColor: PRIMARY,
      itemActiveColor: PRIMARY,
      inkBarColor: PRIMARY,
      titleFontSize: 14,
      cardBg: 'var(--btn-bg)',
    },
    Tag: {
      defaultBg: 'var(--btn-bg)',
      defaultColor: 'var(--btn-text)',
    },
    Progress: {
      defaultColor: BRAND_LIGHT,
      colorSuccess: BRAND,
      remainingColor: 'var(--btn-border)',
      circleTextColor: 'var(--btn-text)',
    },
    Select: {
      optionSelectedBg: 'var(--btn-border)',
      optionActiveBg: 'var(--btn-bg)',
      // See config/antd.ts: antd 6 paints a hovered selected option with this.
      controlItemBgActiveHover: 'var(--btn-border)',
      optionSelectedFontWeight: 600,
      optionSelectedColor: BRAND,
      selectorBg: 'var(--btn-bg)',
      colorText: 'var(--btn-text)',
      colorTextPlaceholder: 'var(--cm-antd-neutral-500)',
      colorBorder: 'var(--btn-border)',
      colorBgContainer: 'var(--btn-bg)',
      colorBgElevated: 'var(--cm-antd-neutral-900)',
      controlItemBgActive: 'var(--btn-border)',
      controlItemBgHover: 'var(--btn-bg)',
      multipleItemBg: 'var(--btn-border)',
    },
    Input: {
      colorBgContainer: 'var(--btn-bg)',
      colorText: 'var(--btn-text)',
      colorTextPlaceholder: 'var(--cm-antd-neutral-500)',
      colorBorder: 'var(--btn-border)',
      colorBgContainerDisabled: 'var(--cm-antd-neutral-900)',
      colorTextDisabled: 'var(--cm-antd-neutral-600)',
      addonBg: 'var(--cm-antd-neutral-900)',
      hoverBorderColor: 'var(--cm-antd-neutral-600)',
      activeBorderColor: 'var(--cm-antd-neutral-500)',
      activeShadow: 'none',
    },
    // Space.Addon (antd 6's input addon): antd 5's padding. Its background, the
    // addonBg above, is --cm-antd-addon-bg in styles/global.css.
    Addon: {
      paddingSM: 11,
      paddingXS: 11,
      fontSizeSM: 14,
    },
    Modal: {
      contentBg: 'var(--btn-bg)',
      headerBg: 'var(--btn-bg)',
      titleColor: 'var(--btn-text)',
      colorText: 'var(--btn-text)',
      footerBg: 'transparent',
    },
    Dropdown: {
      colorBgElevated: 'var(--btn-bg)',
      colorText: 'var(--btn-text)',
      controlItemBgHover: 'var(--btn-border)',
      controlItemBgActive: 'var(--cm-antd-neutral-600)',
    },
    Card: {
      colorBgContainer: 'var(--btn-bg)',
      colorText: 'var(--btn-text)',
      colorTextHeading: 'var(--btn-text)',
      colorBorderSecondary: 'var(--btn-border)',
    },
    Tooltip: {
      colorBgSpotlight: 'var(--btn-border)',
      colorTextLightSolid: 'var(--btn-text)',
    },
    DatePicker: {
      colorBgContainer: 'var(--btn-bg)',
      colorBgElevated: 'var(--cm-antd-neutral-900)',
      colorText: 'var(--btn-text)',
      colorTextPlaceholder: 'var(--cm-antd-neutral-500)',
      colorBorder: 'var(--btn-border)',
      hoverBorderColor: 'var(--cm-antd-neutral-600)',
      activeBorderColor: BRAND,
      cellHoverBg: 'var(--btn-border)',
      cellActiveWithRangeBg: 'var(--btn-border)',
      cellRangeBorderColor: 'transparent',
      cellBgDisabled: 'var(--cm-antd-neutral-900)',
      cellRangeHoverBg: 'var(--cm-antd-neutral-600)',
    },
    Checkbox: {
      colorBgContainer: 'var(--btn-bg)',
      colorBorder: 'var(--btn-border)',
      colorWhite: 'var(--cm-antd-neutral-900)',
    },
    Radio: {
      colorBgContainer: 'var(--btn-bg)',
      colorBorder: 'var(--btn-border)',
      buttonSolidCheckedBg: BRAND,
      buttonSolidCheckedColor: BRAND_TEXT,
      dotColorDisabled: 'var(--cm-antd-neutral-600)',
    },
    Switch: {
      colorPrimary: BRAND,
      colorPrimaryHover: BRAND_LIGHT,
      colorTextTertiary: 'var(--cm-antd-neutral-500)',
      colorTextQuaternary: 'var(--cm-antd-neutral-600)',
      handleBg: 'var(--btn-text)',
    },
    Form: {
      labelColor: 'var(--btn-text)',
    },
    Layout: {
      bodyBg: 'var(--cm-antd-neutral-950)',
      headerBg: 'var(--cm-antd-neutral-900)',
      siderBg: 'var(--cm-antd-neutral-900)',
      triggerBg: 'var(--btn-bg)',
      triggerColor: 'var(--btn-text)',
    },
    Menu: {
      colorBgContainer: 'var(--cm-antd-neutral-900)',
      itemBg: 'transparent',
      itemColor: 'var(--cm-antd-neutral-400)',
      itemHoverBg: 'var(--btn-bg)',
      itemHoverColor: 'var(--btn-text)',
      itemSelectedBg: 'var(--btn-border)',
      itemSelectedColor: BRAND,
      itemActiveBg: 'var(--btn-border)',
      subMenuItemBg: 'var(--cm-antd-neutral-900)',
      darkItemBg: 'var(--cm-antd-neutral-900)',
      darkItemColor: 'var(--cm-antd-neutral-400)',
      darkItemHoverBg: 'var(--btn-bg)',
      darkItemSelectedBg: 'var(--btn-border)',
      darkItemSelectedColor: BRAND,
    },
    Divider: {
      colorSplit: 'var(--btn-border)',
    },
    Avatar: {
      colorTextPlaceholder: 'var(--cm-antd-neutral-400)',
      containerSize: 32,
      groupOverlapping: -8,
    },
    Badge: {
      colorBgContainer: 'var(--danger)',
      // Literal, not var(): same color-ramp-derivation reason as
      // token.colorError/-Warning/-Info above.
      colorError: '#ff4d4f', // --danger
      colorSuccess: PRIMARY,
      colorWarning: '#ffb86a', // --amber-ink, dark
      colorInfo: '#a3b3ff', // --indigo-ink, dark
      textFontWeight: 600,
    },
    Notification: {
      colorBgElevated: 'var(--btn-bg)',
      colorText: 'var(--btn-text)',
      colorTextHeading: 'var(--btn-text)',
      colorIcon: 'var(--cm-antd-neutral-400)',
      colorIconHover: 'var(--btn-text)',
    },
    Message: {
      contentBg: 'var(--btn-bg)',
      colorText: 'var(--btn-text)',
    },
    Spin: {
      colorPrimary: BRAND,
      colorText: 'var(--btn-text)',
    },
    Skeleton: {
      colorFill: 'var(--btn-border)',
      colorFillContent: 'var(--btn-bg)',
    },
    Empty: {
      colorText: 'var(--cm-antd-neutral-400)',
      colorTextDescription: 'var(--cm-antd-neutral-500)',
    },
    Statistic: {
      colorText: 'var(--btn-text)',
      titleColor: 'var(--cm-antd-neutral-400)',
    },
    Collapse: {
      headerBg: 'var(--btn-bg)',
      contentBg: 'var(--cm-antd-neutral-900)',
      colorText: 'var(--btn-text)',
      colorTextHeading: 'var(--btn-text)',
      colorBorder: 'var(--btn-border)',
    },
    Alert: {
      colorText: 'var(--btn-text)',
      colorTextHeading: 'var(--btn-text)',
    },
    Timeline: {
      colorText: 'var(--btn-text)',
      colorBgContainer: 'var(--btn-bg)',
      colorBorder: 'var(--btn-border)',
      dotBg: 'var(--cm-antd-neutral-900)',
    },
    Segmented: {
      colorBgLayout: 'var(--btn-bg)',
      colorBgElevated: 'var(--btn-border)',
      colorText: 'var(--btn-text)',
      colorTextLabel: 'var(--cm-antd-neutral-400)',
      itemSelectedBg: BRAND,
      itemSelectedColor: BRAND_TEXT,
      itemHoverBg: 'var(--btn-border)',
      itemHoverColor: 'var(--btn-text)',
      itemActiveBg: 'var(--cm-antd-neutral-600)',
    },
    Steps: {
      colorText: 'var(--btn-text)',
      colorTextDescription: 'var(--cm-antd-neutral-400)',
      colorBgContainer: 'var(--btn-bg)',
      colorBorderSecondary: 'var(--btn-border)',
      colorSplit: 'var(--btn-border)',
      dotCurrentSize: 10,
      titleLineHeight: 1.2,
    },
    Upload: {
      colorText: 'var(--btn-text)',
      colorTextHeading: 'var(--btn-text)',
      colorBgContainer: 'var(--btn-bg)',
      colorBorder: 'var(--btn-border)',
      colorFillAlter: 'var(--cm-antd-neutral-900)',
    },
    Tree: {
      colorText: 'var(--btn-text)',
      colorTextDescription: 'var(--cm-antd-neutral-400)',
      colorBgContainer: 'var(--cm-antd-neutral-900)',
      nodeHoverBg: 'var(--btn-bg)',
      nodeSelectedBg: 'var(--btn-border)',
    },
    TreeSelect: {
      colorBgContainer: 'var(--btn-bg)',
      colorBgElevated: 'var(--cm-antd-neutral-900)',
      colorText: 'var(--btn-text)',
      colorTextPlaceholder: 'var(--cm-antd-neutral-500)',
      colorBorder: 'var(--btn-border)',
      nodeHoverBg: 'var(--btn-border)',
      nodeSelectedBg: 'var(--cm-antd-neutral-600)',
    },
    Anchor: {
      colorText: 'var(--cm-antd-neutral-400)',
      colorPrimary: BRAND,
      linkPaddingBlock: 4,
      linkPaddingInlineStart: 16,
    },
    Drawer: {
      colorBgElevated: 'var(--btn-bg)',
      colorBgMask: 'rgba(0, 0, 0, 0.6)',
      colorText: 'var(--btn-text)',
    },
    Popover: {
      colorBgElevated: 'var(--btn-bg)',
      colorText: 'var(--btn-text)',
      titleMinWidth: 177,
    },
    Popconfirm: {
      colorText: 'var(--btn-text)',
      colorTextHeading: 'var(--btn-text)',
    },
    Rate: {
      colorText: 'var(--cm-antd-neutral-500)',
      colorFillContent: 'var(--btn-border)',
      starSize: 20,
    },
    Mentions: {
      colorBgContainer: 'var(--btn-bg)',
      colorBgElevated: 'var(--cm-antd-neutral-900)',
      colorText: 'var(--btn-text)',
      colorTextPlaceholder: 'var(--cm-antd-neutral-500)',
      colorBorder: 'var(--btn-border)',
      controlItemBgHover: 'var(--btn-border)',
    },
    AutoComplete: {
      colorBgContainer: 'var(--btn-bg)',
      colorBgElevated: 'var(--cm-antd-neutral-900)',
      colorText: 'var(--btn-text)',
      colorTextPlaceholder: 'var(--cm-antd-neutral-500)',
      colorBorder: 'var(--btn-border)',
    },
    Cascader: {
      colorBgContainer: 'var(--btn-bg)',
      colorBgElevated: 'var(--cm-antd-neutral-900)',
      controlItemBgHover: 'var(--btn-border)',
      controlItemBgActive: 'var(--cm-antd-neutral-600)',
      colorText: 'var(--btn-text)',
      colorTextPlaceholder: 'var(--cm-antd-neutral-500)',
      colorBorder: 'var(--btn-border)',
    },
    Slider: {
      trackBg: 'var(--btn-border)',
      trackHoverBg: 'var(--cm-antd-neutral-600)',
      trackBgDisabled: 'var(--btn-bg)',
      railBg: 'var(--btn-border)',
      railHoverBg: 'var(--cm-antd-neutral-600)',
      handleColor: BRAND,
      handleActiveColor: BRAND_LIGHT,
      dotBorderColor: 'var(--btn-border)',
      dotActiveBorderColor: BRAND,
    },
    Typography: {
      colorText: 'var(--btn-text)',
      colorTextHeading: 'var(--btn-text)',
      colorTextDescription: 'var(--cm-antd-neutral-400)',
      colorTextSecondary: 'var(--cm-antd-neutral-400)',
      colorTextDisabled: 'var(--cm-antd-neutral-500)',
      // Typography.Link follows the global ink link colour too. Literal, not
      // var() (same color-ramp-derivation reason as token.colorLink above).
      colorLink: '#d9dbe3',
      colorLinkHover: '#f1f2f6',
      colorLinkActive: '#f1f2f6',
    },
    Breadcrumb: {
      colorText: 'var(--cm-antd-neutral-400)',
      colorTextDescription: 'var(--cm-antd-neutral-400)',
      colorBgTextHover: 'var(--btn-bg)',
      itemColor: 'var(--cm-antd-neutral-400)',
      lastItemColor: 'var(--btn-text)',
      linkColor: 'var(--cm-antd-neutral-400)',
      linkHoverColor: BRAND,
      separatorColor: 'var(--cm-antd-neutral-500)',
    },
    Descriptions: {
      colorText: 'var(--btn-text)',
      colorTextSecondary: 'var(--cm-antd-neutral-400)',
      colorFillAlter: 'var(--btn-bg)',
      colorSplit: 'var(--btn-border)',
      labelBg: 'var(--cm-antd-neutral-900)',
    },
    Result: {
      colorText: 'var(--btn-text)',
      colorTextHeading: 'var(--btn-text)',
      colorTextDescription: 'var(--cm-antd-neutral-400)',
      colorSuccess: PRIMARY,
      // Literal, not var(): same color-ramp-derivation reason as
      // token.colorError/-Warning/-Info above.
      colorError: '#ff4d4f', // --danger
      colorWarning: '#ffb86a', // --amber-ink, dark
      colorInfo: '#a3b3ff', // --indigo-ink, dark
    },
    Transfer: {
      colorBgContainer: 'var(--btn-bg)',
      colorBorder: 'var(--btn-border)',
      colorText: 'var(--btn-text)',
      colorTextDisabled: 'var(--cm-antd-neutral-500)',
      itemHoverBg: 'var(--btn-border)',
      itemSelectedBg: 'var(--cm-antd-neutral-600)',
      headerBg: 'var(--cm-antd-neutral-900)',
    },
    Comment: {
      colorText: 'var(--btn-text)',
      colorTextSecondary: 'var(--cm-antd-neutral-400)',
      colorTextTertiary: 'var(--cm-antd-neutral-500)',
      actionColor: 'var(--cm-antd-neutral-400)',
      actionHoverColor: BRAND,
      authorNameColor: 'var(--btn-text)',
      authorTimeColor: 'var(--cm-antd-neutral-400)',
      avatarBg: 'var(--btn-border)',
      contentBg: 'var(--btn-bg)',
    },
    Image: {
      colorBgMask: 'rgba(0, 0, 0, 0.85)',
      colorTextLightSolid: 'var(--btn-text)',
      previewOperationColor: 'var(--cm-antd-neutral-400)',
      previewOperationColorHover: 'var(--btn-text)',
      previewOperationColorDisabled: 'var(--cm-antd-neutral-600)',
    },
    Carousel: {
      colorBgContainer: 'var(--btn-bg)',
      dotWidth: 16,
      dotHeight: 3,
      dotActiveWidth: 24,
    },
    Calendar: {
      colorBgContainer: 'var(--btn-bg)',
      colorBgDateSelected: 'var(--btn-border)',
      colorText: 'var(--btn-text)',
      colorTextDisabled: 'var(--cm-antd-neutral-500)',
      colorBorder: 'var(--btn-border)',
      colorSplit: 'var(--btn-border)',
      colorBgHeader: 'var(--cm-antd-neutral-900)',
      colorTextHeading: 'var(--btn-text)',
    },
    FloatButton: {
      colorText: BRAND_TEXT,
      colorBgElevated: BRAND,
      colorTextLightSolid: BRAND_TEXT,
    },
  },
};

export default darkTheme;
