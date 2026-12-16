// UI Components
import BackButton from './ui/buttons/BackButton';
import BannerDismissButton from './ui/buttons/BannerDismissButton';
import ButtonNew from './ui/buttons/ButtonNew';
import DisclosureChevronButton from './ui/buttons/DisclosureChevronButton';
import ExternalLink from './ui/buttons/ExternalLink';
import IconButtonSquare from './ui/buttons/IconButtonSquare';
import IconMore from './ui/buttons/IconMore';
import LateOverrideButton, { QuizLateWaiverButton } from './ui/buttons/LateOverrideButton';
import ModalCloseButton from './ui/buttons/ModalCloseButton';
import RowActionAnchor from './ui/buttons/RowActionAnchor';
import RowActionButton from './ui/buttons/RowActionButton';
import TableActionButtons from './ui/buttons/TableActionButtons';

import BackNavLink from './ui/links/BackNavLink';
import BreadcrumbTrail from './ui/links/BreadcrumbTrail';
import RowTitleLink from './ui/links/RowTitleLink';
import SeeAllLink from './ui/links/SeeAllLink';
import TextLink from './ui/links/TextLink';

import CardHeader from './ui/cards/CardHeader';

import Error from './ui/feedback/Error';
import ErrorMessage from './ui/feedback/ErrorMessage';
import TypingIndicator from './ui/feedback/TypingIndicator';
import InlineNotice from './ui/feedback/InlineNotice';

import MultiSelect from './ui/inputs/MultiSelect';
import SearchInput from './ui/inputs/SearchInput';

import SegmentedControl from './ui/SegmentedControl';

import AvatarStack from './ui/display/AvatarStack';
import Countdown from './ui/display/Countdown';
import Emoji from './ui/display/Emoji';
import EmptyState from './ui/display/EmptyState';
import Eyebrow from './ui/display/Eyebrow';
import InfoTooltip from './ui/display/InfoTooltip';
import RepositoryAssignmentStatus from './ui/display/RepositoryAssignmentStatus';
import Label from './ui/display/Label';
import PageTitle from './ui/display/PageTitle';
import SectionHeader from './ui/display/SectionHeader';
import SectionRule from './ui/display/SectionRule';
import TableOfContents, { useActiveHeading } from './ui/display/TableOfContents';

import QuizEvaluation from './ui/display/QuizEvaluation';

// Layout Components
import SettingSection from './layout/containers/SettingSection';

import CommonLayout from './layout/navigation/CommonLayout';
import NavIconButton from './layout/navigation/NavIconButton';
import ProfilePillTrigger from './layout/navigation/ProfilePillTrigger';
import UserHeader from './layout/navigation/UserHeader';

// Feature Components
import EmojiGrader from './features/grading/EmojiGrader';
import EmojisDisplay from './features/grading/EmojisDisplay';
import GradeBadge from './features/grading/GradeBadge';
import GradeLabel from './features/grading/GradeLabel';

import ProfileDropdown from './features/profile/ProfileDropdown';
import UserThumbnailView from './features/profile/UserThumbnailView';

// The attempt drawer's body: QuizChat for an attempt on the chat runtime, a
// read-only transcript for one from the retired ai-agent runtime.
import QuizAttemptView from './features/quiz/QuizAttemptView';

import AvatarGroup from './features/teams/AvatarGroup';
import TeamThumbnailView from './features/teams/TeamThumbnailView';

import RecentViewers from './features/presence/RecentViewers';

// Shared Components
import StatsCard from './shared/stats/StatsCard';
import StatsGradingProgress from './shared/stats/StatsGradingProgress';
import TAGradingLeaderboard from './shared/stats/TAGradingLeaderboard';

import EditableCell from './shared/tables/EditableCell';

import RegradeRequestsTable from './shared/views/RegradeRequestsTable';
import TokensLog from './shared/views/TokensLog';

// Utils
import ProTierFeature from './utils/hocs/ProTierFeature';
import RequireRole from './utils/hocs/RequireRole';

export {
  // UI Components - Buttons
  BackButton,
  BannerDismissButton,
  ButtonNew,
  DisclosureChevronButton,
  ExternalLink,
  IconButtonSquare,
  IconMore,
  LateOverrideButton,
  ModalCloseButton,
  QuizLateWaiverButton,
  RowActionAnchor,
  RowActionButton,
  TableActionButtons,

  // UI Components - Links
  BackNavLink,
  BreadcrumbTrail,
  RowTitleLink,
  SeeAllLink,
  TextLink,

  // UI Components - Cards
  CardHeader,

  // UI Components - Feedback
  Error,
  ErrorMessage,
  TypingIndicator,
  InlineNotice,

  // UI Components - Inputs
  MultiSelect,
  SearchInput,
  SegmentedControl,

  // UI Components - Display
  AvatarStack,
  Countdown,
  Emoji,
  EmptyState,
  Eyebrow,
  InfoTooltip,
  RepositoryAssignmentStatus,
  Label,
  PageTitle,
  SectionHeader,
  SectionRule,
  TableOfContents,
  useActiveHeading,

  // Layout Components
  CommonLayout,
  NavIconButton,
  ProfilePillTrigger,
  SettingSection,
  UserHeader,

  // Feature Components - Grading
  EmojiGrader,
  EmojisDisplay,
  GradeBadge,
  GradeLabel,

  // Feature Components - Profile
  ProfileDropdown,
  UserThumbnailView,

  // Feature Components - Quiz
  QuizAttemptView,

  // Feature Components - Teams
  AvatarGroup,
  TeamThumbnailView,

  // Feature Components - Presence
  RecentViewers,

  // Shared Components - Stats
  StatsCard,
  StatsGradingProgress,
  TAGradingLeaderboard,

  // Shared Components - Tables
  EditableCell,

  // Shared Components - Views
  RegradeRequestsTable,
  TokensLog,
  QuizEvaluation,

  // Utils - HOCs
  ProTierFeature,
  RequireRole,
};
