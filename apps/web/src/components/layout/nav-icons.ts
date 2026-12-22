import type { ComponentType } from 'react';
import {
  Calculator,
  CalendarDays,
  CalendarOff,
  ClipboardCheck,
  Cpu,
  FileCheck2,
  FileText,
  Home,
  Image as ImageIcon,
  Landmark,
  LayoutDashboard,
  Lock,
  Mail,
  MoreHorizontal,
  Receipt,
  Scale,
  ScrollText,
  Settings,
  Shield,
  User,
  UserCheck,
  Users,
} from 'lucide-react';

/**
 * The icon set the navigation may use.
 *
 * Static imports, one per icon, so the bundler tree-shakes the rest of
 * lucide-react away: the shell's bundle budget is 180 KB gzipped and an icon
 * library imported wholesale is the fastest way to blow it. A nav item names
 * an icon from this map; there is no dynamic import and no string lookup into
 * the whole library.
 */
export const NAV_ICONS = {
  dashboard: LayoutDashboard,
  payroll: Calculator,
  validation: ClipboardCheck,
  reconciliation: Scale,
  compliance: FileCheck2,
  employees: Users,
  attendance: CalendarDays,
  leave: CalendarOff,
  team: UserCheck,
  self: User,
  setup: Settings,
  branding: ImageIcon,
  admin: Shield,
  privacy: Lock,
  audit: ScrollText,
  devices: Cpu,
  home: Home,
  payslips: Receipt,
  documents: FileText,
  tax: Landmark,
  letters: Mail,
  more: MoreHorizontal,
} satisfies Record<string, ComponentType<{ className?: string; strokeWidth?: number; 'aria-hidden'?: boolean }>>;

export type NavIconName = keyof typeof NAV_ICONS;
