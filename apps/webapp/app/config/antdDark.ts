import { BRAND, BRAND_LIGHT, BRAND_TEXT, PRIMARY } from './theme.ts';
import { ANTD_V5_BOX_SHADOW_TERTIARY } from './antd.ts';

// Keep in sync with --font-sans (see config/antd.ts). Ant components otherwise
// fall back to the default system font stack instead of Mona Sans.
const FONT_SANS =
  "'Mona Sans Variable', 'Mona Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

const darkTheme = {
  token: {
    colorPrimary: BRAND,
    fontFamily: FONT_SANS,
    colorTextBase: '#e5e5e5',
    colorBgBase: '#262626',
    colorBgContainer: '#171717',
    colorBgElevated: '#262626',
    colorBgLayout: '#0a0a0a',
    colorBorder: '#404040',
    colorBorderSecondary: '#262626',
    colorText: '#e5e5e5',
    colorTextSecondary: '#a3a3a3',
    colorTextTertiary: '#737373',
    colorTextQuaternary: '#525252',
    // See config/antd.ts: links are ink, green is reserved for primary actions.
    colorLink: '#d9dbe3', // --ink-1 (dark)
    colorLinkHover: '#f1f2f6', // --ink-0 (dark)
    colorLinkActive: '#f1f2f6',
    colorBgSolidActive: BRAND,
    colorSuccess: PRIMARY,
    colorWarning: '#f59e0b',
    colorError: '#ef4444',
    colorInfo: '#3b82f6',
    // antd 6's dark algorithm derives its shadows from a white colorShadow (a
    // faint glow); black gives back antd 5's shadows. See config/antd.ts.
    colorShadow: '#000',
    boxShadowTertiary: ANTD_V5_BOX_SHADOW_TERTIARY,
    // antd 6 borders disabled inputs with this (#686868 on dark), where
    // antd 5 kept colorBorder: a disabled select stood out more than an
    // enabled one. Buttons set their own below.
    colorBorderDisabled: '#404040',
  },
  components: {
    Button: {
      algorithm: true,
      // See config/antd.ts: Button re-derives its own link colour.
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
      colorTextLightSolid: '#ffffff',
      defaultHoverColor: BRAND_TEXT,
      defaultBg: '#262626',
      defaultBorderColor: '#404040',
      defaultColor: '#e5e5e5',
      defaultHoverBg: '#404040',
      defaultHoverBorderColor: '#525252',
      // A disabled button keeps colorBorder (green), as in antd 5; antd 6
      // borders it with colorBorderDisabled, which `algorithm` re-derives grey.
      colorBorderDisabled: BRAND,
      // `type="text"` buttons take their colour from colorText, which is
      // BRAND_TEXT (black, for text on the green fill) above. Without these
      // they render black on the dark surface.
      textTextColor: '#e5e5e5',
      textTextHoverColor: '#f5f5f5',
      textTextActiveColor: '#f5f5f5',
      // Remove box shadow
      primaryShadow: 'none',
      defaultShadow: 'none',
      dangerShadow: 'none',
    },
    Table: {
      // Aligned to the slate panel design tokens (--panel/--line) so the table
      // blends into its `bg-panel` card instead of reading as a flat neutral block.
      headerBg: '#1c2030', // --panel-tint, a subtle lift over the card
      headerColor: '#d9dbe3', // --ink-1
      headerSortActiveBg: '#1f2333', // --nav-hover
      headerSortHoverBg: '#1f2333',
      bodySortBg: '#171a25', // --panel
      rowSelectedBg: '#1f2333',
      rowSelectedHoverBg: '#23283a',
      rowHoverBg: '#1e2232', // --panel-hover
      colorBgContainer: '#171a25', // --panel: body matches the card surface
      colorText: '#d9dbe3',
      colorTextHeading: '#d9dbe3',
      borderColor: '#262a38', // --line
      headerBorderRadius: 8,
    },
    Tabs: {
      colorText: '#a3a3a3',
      colorTextActive: '#e5e5e5',
      colorPrimary: PRIMARY,
      colorPrimaryHover: PRIMARY,
      colorPrimaryActive: PRIMARY,
      colorBgContainer: 'transparent',
      itemColor: '#a3a3a3',
      itemSelectedColor: PRIMARY,
      itemHoverColor: PRIMARY,
      itemActiveColor: PRIMARY,
      inkBarColor: PRIMARY,
      titleFontSize: 14,
      cardBg: '#262626',
    },
    Tag: {
      defaultBg: '#262626',
      defaultColor: '#e5e5e5',
    },
    Progress: {
      defaultColor: BRAND_LIGHT,
      colorSuccess: BRAND,
      remainingColor: '#404040',
      circleTextColor: '#e5e5e5',
    },
    Select: {
      optionSelectedBg: '#404040',
      optionActiveBg: '#262626',
      // See config/antd.ts: antd 6 paints a hovered selected option with this.
      controlItemBgActiveHover: '#404040',
      optionSelectedFontWeight: 600,
      optionSelectedColor: BRAND,
      selectorBg: '#262626',
      colorText: '#e5e5e5',
      colorTextPlaceholder: '#737373',
      colorBorder: '#404040',
      colorBgContainer: '#262626',
      colorBgElevated: '#171717',
      controlItemBgActive: '#404040',
      controlItemBgHover: '#262626',
      multipleItemBg: '#404040',
    },
    Input: {
      colorBgContainer: '#262626',
      colorText: '#e5e5e5',
      colorTextPlaceholder: '#737373',
      colorBorder: '#404040',
      colorBgContainerDisabled: '#171717',
      colorTextDisabled: '#525252',
      addonBg: '#171717',
      hoverBorderColor: '#525252',
      activeBorderColor: '#737373',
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
      contentBg: '#262626',
      headerBg: '#262626',
      titleColor: '#e5e5e5',
      colorText: '#e5e5e5',
      footerBg: 'transparent',
    },
    Dropdown: {
      colorBgElevated: '#262626',
      colorText: '#e5e5e5',
      controlItemBgHover: '#404040',
      controlItemBgActive: '#525252',
    },
    Card: {
      colorBgContainer: '#262626',
      colorText: '#e5e5e5',
      colorTextHeading: '#e5e5e5',
      colorBorderSecondary: '#404040',
    },
    Tooltip: {
      colorBgSpotlight: '#404040',
      colorTextLightSolid: '#e5e5e5',
    },
    DatePicker: {
      colorBgContainer: '#262626',
      colorBgElevated: '#171717',
      colorText: '#e5e5e5',
      colorTextPlaceholder: '#737373',
      colorBorder: '#404040',
      hoverBorderColor: '#525252',
      activeBorderColor: BRAND,
      cellHoverBg: '#404040',
      cellActiveWithRangeBg: '#404040',
      cellRangeBorderColor: 'transparent',
      cellBgDisabled: '#171717',
      cellRangeHoverBg: '#525252',
    },
    Checkbox: {
      colorBgContainer: '#262626',
      colorBorder: '#404040',
      colorWhite: '#171717',
    },
    Radio: {
      colorBgContainer: '#262626',
      colorBorder: '#404040',
      buttonSolidCheckedBg: BRAND,
      buttonSolidCheckedColor: BRAND_TEXT,
      dotColorDisabled: '#525252',
    },
    Switch: {
      colorPrimary: BRAND,
      colorPrimaryHover: BRAND_LIGHT,
      colorTextTertiary: '#737373',
      colorTextQuaternary: '#525252',
      handleBg: '#e5e5e5',
    },
    Form: {
      labelColor: '#e5e5e5',
    },
    Layout: {
      bodyBg: '#0a0a0a',
      headerBg: '#171717',
      siderBg: '#171717',
      triggerBg: '#262626',
      triggerColor: '#e5e5e5',
    },
    Menu: {
      colorBgContainer: '#171717',
      itemBg: 'transparent',
      itemColor: '#a3a3a3',
      itemHoverBg: '#262626',
      itemHoverColor: '#e5e5e5',
      itemSelectedBg: '#404040',
      itemSelectedColor: BRAND,
      itemActiveBg: '#404040',
      subMenuItemBg: '#171717',
      darkItemBg: '#171717',
      darkItemColor: '#a3a3a3',
      darkItemHoverBg: '#262626',
      darkItemSelectedBg: '#404040',
      darkItemSelectedColor: BRAND,
    },
    Divider: {
      colorSplit: '#404040',
    },
    Avatar: {
      colorTextPlaceholder: '#a3a3a3',
      containerSize: 32,
      groupOverlapping: -8,
    },
    Badge: {
      colorBgContainer: '#ef4444',
      colorError: '#ef4444',
      colorSuccess: PRIMARY,
      colorWarning: '#f59e0b',
      colorInfo: '#3b82f6',
      textFontWeight: 600,
    },
    Notification: {
      colorBgElevated: '#262626',
      colorText: '#e5e5e5',
      colorTextHeading: '#e5e5e5',
      colorIcon: '#a3a3a3',
      colorIconHover: '#e5e5e5',
    },
    Message: {
      contentBg: '#262626',
      colorText: '#e5e5e5',
    },
    Spin: {
      colorPrimary: BRAND,
      colorText: '#e5e5e5',
    },
    Skeleton: {
      colorFill: '#404040',
      colorFillContent: '#262626',
    },
    Empty: {
      colorText: '#a3a3a3',
      colorTextDescription: '#737373',
    },
    Statistic: {
      colorText: '#e5e5e5',
      titleColor: '#a3a3a3',
    },
    Collapse: {
      headerBg: '#262626',
      contentBg: '#171717',
      colorText: '#e5e5e5',
      colorTextHeading: '#e5e5e5',
      colorBorder: '#404040',
    },
    Alert: {
      colorText: '#e5e5e5',
      colorTextHeading: '#e5e5e5',
    },
    Timeline: {
      colorText: '#e5e5e5',
      colorBgContainer: '#262626',
      colorBorder: '#404040',
      dotBg: '#171717',
    },
    Segmented: {
      colorBgLayout: '#262626',
      colorBgElevated: '#404040',
      colorText: '#e5e5e5',
      colorTextLabel: '#a3a3a3',
      itemSelectedBg: BRAND,
      itemSelectedColor: BRAND_TEXT,
      itemHoverBg: '#404040',
      itemHoverColor: '#e5e5e5',
      itemActiveBg: '#525252',
    },
    Steps: {
      colorText: '#e5e5e5',
      colorTextDescription: '#a3a3a3',
      colorBgContainer: '#262626',
      colorBorderSecondary: '#404040',
      colorSplit: '#404040',
      dotCurrentSize: 10,
      titleLineHeight: 1.2,
    },
    Upload: {
      colorText: '#e5e5e5',
      colorTextHeading: '#e5e5e5',
      colorBgContainer: '#262626',
      colorBorder: '#404040',
      colorFillAlter: '#171717',
    },
    Tree: {
      colorText: '#e5e5e5',
      colorTextDescription: '#a3a3a3',
      colorBgContainer: '#171717',
      nodeHoverBg: '#262626',
      nodeSelectedBg: '#404040',
    },
    TreeSelect: {
      colorBgContainer: '#262626',
      colorBgElevated: '#171717',
      colorText: '#e5e5e5',
      colorTextPlaceholder: '#737373',
      colorBorder: '#404040',
      nodeHoverBg: '#404040',
      nodeSelectedBg: '#525252',
    },
    Anchor: {
      colorText: '#a3a3a3',
      colorPrimary: BRAND,
      linkPaddingBlock: 4,
      linkPaddingInlineStart: 16,
    },
    Drawer: {
      colorBgElevated: '#262626',
      colorBgMask: 'rgba(0, 0, 0, 0.6)',
      colorText: '#e5e5e5',
    },
    Popover: {
      colorBgElevated: '#262626',
      colorText: '#e5e5e5',
      titleMinWidth: 177,
    },
    Popconfirm: {
      colorText: '#e5e5e5',
      colorTextHeading: '#e5e5e5',
    },
    Rate: {
      colorText: '#737373',
      colorFillContent: '#404040',
      starSize: 20,
    },
    Mentions: {
      colorBgContainer: '#262626',
      colorBgElevated: '#171717',
      colorText: '#e5e5e5',
      colorTextPlaceholder: '#737373',
      colorBorder: '#404040',
      controlItemBgHover: '#404040',
    },
    AutoComplete: {
      colorBgContainer: '#262626',
      colorBgElevated: '#171717',
      colorText: '#e5e5e5',
      colorTextPlaceholder: '#737373',
      colorBorder: '#404040',
    },
    Cascader: {
      colorBgContainer: '#262626',
      colorBgElevated: '#171717',
      controlItemBgHover: '#404040',
      controlItemBgActive: '#525252',
      colorText: '#e5e5e5',
      colorTextPlaceholder: '#737373',
      colorBorder: '#404040',
    },
    Slider: {
      trackBg: '#404040',
      trackHoverBg: '#525252',
      trackBgDisabled: '#262626',
      railBg: '#404040',
      railHoverBg: '#525252',
      handleColor: BRAND,
      handleActiveColor: BRAND_LIGHT,
      dotBorderColor: '#404040',
      dotActiveBorderColor: BRAND,
    },
    Typography: {
      colorText: '#e5e5e5',
      colorTextHeading: '#e5e5e5',
      colorTextDescription: '#a3a3a3',
      colorTextSecondary: '#a3a3a3',
      colorTextDisabled: '#737373',
      // Typography.Link follows the global ink link colour too.
      colorLink: '#d9dbe3',
      colorLinkHover: '#f1f2f6',
      colorLinkActive: '#f1f2f6',
    },
    Breadcrumb: {
      colorText: '#a3a3a3',
      colorTextDescription: '#a3a3a3',
      colorBgTextHover: '#262626',
      itemColor: '#a3a3a3',
      lastItemColor: '#e5e5e5',
      linkColor: '#a3a3a3',
      linkHoverColor: BRAND,
      separatorColor: '#737373',
    },
    Descriptions: {
      colorText: '#e5e5e5',
      colorTextSecondary: '#a3a3a3',
      colorFillAlter: '#262626',
      colorSplit: '#404040',
      labelBg: '#171717',
    },
    Result: {
      colorText: '#e5e5e5',
      colorTextHeading: '#e5e5e5',
      colorTextDescription: '#a3a3a3',
      colorSuccess: PRIMARY,
      colorError: '#ef4444',
      colorWarning: '#f59e0b',
      colorInfo: '#3b82f6',
    },
    Transfer: {
      colorBgContainer: '#262626',
      colorBorder: '#404040',
      colorText: '#e5e5e5',
      colorTextDisabled: '#737373',
      itemHoverBg: '#404040',
      itemSelectedBg: '#525252',
      headerBg: '#171717',
    },
    Comment: {
      colorText: '#e5e5e5',
      colorTextSecondary: '#a3a3a3',
      colorTextTertiary: '#737373',
      actionColor: '#a3a3a3',
      actionHoverColor: BRAND,
      authorNameColor: '#e5e5e5',
      authorTimeColor: '#a3a3a3',
      avatarBg: '#404040',
      contentBg: '#262626',
    },
    Image: {
      colorBgMask: 'rgba(0, 0, 0, 0.85)',
      colorTextLightSolid: '#e5e5e5',
      previewOperationColor: '#a3a3a3',
      previewOperationColorHover: '#e5e5e5',
      previewOperationColorDisabled: '#525252',
    },
    Carousel: {
      colorBgContainer: '#262626',
      dotWidth: 16,
      dotHeight: 3,
      dotActiveWidth: 24,
    },
    Calendar: {
      colorBgContainer: '#262626',
      colorBgDateSelected: '#404040',
      colorText: '#e5e5e5',
      colorTextDisabled: '#737373',
      colorBorder: '#404040',
      colorSplit: '#404040',
      colorBgHeader: '#171717',
      colorTextHeading: '#e5e5e5',
    },
    FloatButton: {
      colorText: BRAND_TEXT,
      colorBgElevated: BRAND,
      colorTextLightSolid: BRAND_TEXT,
    },
  },
};

export default darkTheme;
