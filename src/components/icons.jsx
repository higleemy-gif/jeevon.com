/**
 * Small, dependency-free icon set.
 *
 * All icons are 24x24 stroke SVGs that inherit `currentColor` and are marked
 * `aria-hidden` — they are decorative, so the adjacent text carries the meaning.
 */

/** Shared wrapper so every icon has identical stroke treatment. */
function Icon({ children, className = 'size-6', ...rest }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  )
}

/* -------------------------------------------------------------------------- */
/* Benefits                                                                   */
/* -------------------------------------------------------------------------- */

/** Genuine / verified products */
export function ShieldCheckIcon(props) {
  return (
    <Icon {...props}>
      <path d="M12 3 5 6v5.5c0 4.2 2.9 7.6 7 8.5 4.1-.9 7-4.3 7-8.5V6l-7-3Z" />
      <path d="m9.2 12 2 2 3.6-3.8" />
    </Icon>
  )
}

/** Dermatologist-safe / gentle formulas */
export function DropletIcon(props) {
  return (
    <Icon {...props}>
      <path d="M12 3.5c3 3.4 5.5 6.2 5.5 9.2a5.5 5.5 0 0 1-11 0c0-3 2.5-5.8 5.5-9.2Z" />
      <path d="M9.5 14.2a2.8 2.8 0 0 0 2.8 2.8" />
    </Icon>
  )
}

/** Doorstep delivery */
export function TruckIcon(props) {
  return (
    <Icon {...props}>
      <path d="M3 7h10v9H3z" />
      <path d="M13 10h3.5l2.5 3v3H13z" />
      <circle cx="7" cy="18.5" r="1.6" />
      <circle cx="16.5" cy="18.5" r="1.6" />
    </Icon>
  )
}

/** Easy human support */
export function SupportIcon(props) {
  return (
    <Icon {...props}>
      <path d="M5 13v-1a7 7 0 0 1 14 0v1" />
      <path d="M5 13h1.6a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2v-1a2 2 0 0 1 2-2Z" />
      <path d="M19 13h-1.6a1 1 0 0 0-1 1v3a1 1 0 0 0 1 1H19a2 2 0 0 0 2-2v-1a2 2 0 0 0-2-2Z" />
    </Icon>
  )
}

/* -------------------------------------------------------------------------- */
/* UI                                                                         */
/* -------------------------------------------------------------------------- */

export function MenuIcon(props) {
  return (
    <Icon {...props}>
      <path d="M4 7h16M4 12h16M4 17h16" />
    </Icon>
  )
}

export function CloseIcon(props) {
  return (
    <Icon {...props}>
      <path d="M6 6l12 12M18 6 6 18" />
    </Icon>
  )
}

export function CheckCircleIcon(props) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="m8.5 12.2 2.3 2.3 4.7-5" />
    </Icon>
  )
}

export function AlertIcon(props) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v4.5M12 16h.01" />
    </Icon>
  )
}

export function ArrowRightIcon(props) {
  return (
    <Icon {...props}>
      <path d="M4 12h15M13 6l6 6-6 6" />
    </Icon>
  )
}

/** Inline spinner for the submit button's loading state. */
export function SpinnerIcon({ className = 'size-5' }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      className={`${className} animate-spin`}
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.5" opacity="0.25" />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
    </svg>
  )
}

/* -------------------------------------------------------------------------- */
/* Footer / contact                                                           */
/* -------------------------------------------------------------------------- */

export function PhoneIcon(props) {
  return (
    <Icon {...props}>
      <path d="M6.5 3.5h2.2l1.3 3.4-1.8 1.3a9.5 9.5 0 0 0 4.6 4.6l1.3-1.8 3.4 1.3v2.2a2 2 0 0 1-2.2 2A14.5 14.5 0 0 1 4.5 5.7a2 2 0 0 1 2-2.2Z" />
    </Icon>
  )
}

export function MailIcon(props) {
  return (
    <Icon {...props}>
      <path d="M3.5 6.5h17v11h-17z" />
      <path d="m4 7 8 5.5L20 7" />
    </Icon>
  )
}

export function PinIcon(props) {
  return (
    <Icon {...props}>
      <path d="M12 21s6.5-5.6 6.5-10.3A6.5 6.5 0 0 0 5.5 10.7C5.5 15.4 12 21 12 21Z" />
      <circle cx="12" cy="10.5" r="2.3" />
    </Icon>
  )
}

export function InstagramIcon(props) {
  return (
    <Icon {...props}>
      <rect x="3.5" y="3.5" width="17" height="17" rx="5" />
      <circle cx="12" cy="12" r="3.8" />
      <path d="M16.8 7.2h.01" />
    </Icon>
  )
}

export function FacebookIcon(props) {
  return (
    <Icon {...props}>
      <path d="M14.5 8.5h2V5.8h-2.2A3.3 3.3 0 0 0 11 9.1v1.6H9v2.7h2V21h3v-7.6h2.2l.4-2.7H14V9.4c0-.5.2-.9.5-.9Z" />
    </Icon>
  )
}

export function WhatsAppIcon(props) {
  return (
    <Icon {...props}>
      <path d="M4 20l1.2-3.4A8 8 0 1 1 8.4 19.3L4 20Z" />
      <path d="M9.2 9.1c.4 1.9 1.8 3.3 3.7 3.7l.9-1.1 1.8.8v1a1 1 0 0 1-1.1 1 7 7 0 0 1-6-6 1 1 0 0 1 1-1.1h1l.8 1.8-1.1.9Z" />
    </Icon>
  )
}

/* -------------------------------------------------------------------------- */
/* Dashboard and admin                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Appended for the member dashboard and the administrator console. Same 24x24
 * stroke treatment through the same `<Icon>` wrapper as everything above, so no
 * new icon idiom and no icon dependency. The existing icons are untouched.
 */

/** Copy the referral link to the clipboard. */
export function CopyIcon(props) {
  return (
    <Icon {...props}>
      <rect x="9" y="9" width="11" height="11" rx="2.5" />
      <path d="M15 6.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h.5" />
    </Icon>
  )
}

/** Reveal a masked E-PIN code. */
export function EyeIcon(props) {
  return (
    <Icon {...props}>
      <path d="M2.5 12S6 6.5 12 6.5 21.5 12 21.5 12S18 17.5 12 17.5 2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="2.8" />
    </Icon>
  )
}

/** Hide a revealed E-PIN code. */
export function EyeOffIcon(props) {
  return (
    <Icon {...props}>
      <path d="M4 4.5 20 20" />
      <path d="M9.6 6.9A9.6 9.6 0 0 1 12 6.5c6 0 9.5 5.5 9.5 5.5a16 16 0 0 1-2.8 3.3" />
      <path d="M6.3 8.5A15.6 15.6 0 0 0 2.5 12S6 17.5 12 17.5a9.7 9.7 0 0 0 3-.46" />
      <path d="M9.6 9.9a2.8 2.8 0 0 0 3.9 3.9" />
    </Icon>
  )
}

/** Upload a KYC document. */
export function UploadIcon(props) {
  return (
    <Icon {...props}>
      <path d="M12 16V5" />
      <path d="m8 9 4-4 4 4" />
      <path d="M4 15v2.5A2.5 2.5 0 0 0 6.5 20h11A2.5 2.5 0 0 0 20 17.5V15" />
    </Icon>
  )
}

/** Export a CSV. */
export function DownloadIcon(props) {
  return (
    <Icon {...props}>
      <path d="M12 5v11" />
      <path d="m8 12 4 4 4-4" />
      <path d="M4 15v2.5A2.5 2.5 0 0 0 6.5 20h11A2.5 2.5 0 0 0 20 17.5V15" />
    </Icon>
  )
}

/** Filter and search controls. */
export function SearchIcon(props) {
  return (
    <Icon {...props}>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m16 16 4 4" />
    </Icon>
  )
}

/** The locked tree state, for a member who has not activated yet. */
export function LockIcon(props) {
  return (
    <Icon {...props}>
      <rect x="5" y="10.5" width="14" height="9.5" rx="2.5" />
      <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
      <path d="M12 14v2.5" />
    </Icon>
  )
}

/** The earnings wallet. */
export function WalletIcon(props) {
  return (
    <Icon {...props}>
      <rect x="3.5" y="6.5" width="17" height="12" rx="3" />
      <path d="M3.5 10.5h17" />
      <path d="M16.5 14.5h1.5" />
    </Icon>
  )
}

/**
 * A bank. The weekly payout run, as distinct from the wallet it draws from —
 * money that has left Jeevon rather than money it still owes.
 */
export function BankIcon(props) {
  return (
    <Icon {...props}>
      <path d="M3.5 9.5 12 4.5l8.5 5" />
      <path d="M5.5 9.5v9M9.5 9.5v9M14.5 9.5v9M18.5 9.5v9" />
      <path d="M3 18.5h18" />
    </Icon>
  )
}

/** The genealogy tree. */
export function TreeIcon(props) {
  return (
    <Icon {...props}>
      <rect x="9.5" y="3.5" width="5" height="4" rx="1.2" />
      <rect x="3.5" y="16.5" width="5" height="4" rx="1.2" />
      <rect x="15.5" y="16.5" width="5" height="4" rx="1.2" />
      <path d="M12 7.5v4M6 16.5v-2.5h12v2.5" />
    </Icon>
  )
}

/** The E-PIN wallet. */
export function TicketIcon(props) {
  return (
    <Icon {...props}>
      <path d="M3.5 8.5A2 2 0 0 1 5.5 6.5h13a2 2 0 0 1 2 2v1.3a2.2 2.2 0 0 0 0 4.4v1.3a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-1.3a2.2 2.2 0 0 0 0-4.4Z" />
      <path d="M9.5 10v4" />
    </Icon>
  )
}

/** Members, used by the direct-referrals and admin member list links. */
export function UsersIcon(props) {
  return (
    <Icon {...props}>
      <circle cx="9.5" cy="9" r="3.2" />
      <path d="M4 19.5a5.5 5.5 0 0 1 11 0" />
      <path d="M16 7.1a3 3 0 0 1 0 5.8" />
      <path d="M17.2 15.4a5.5 5.5 0 0 1 2.8 4.1" />
    </Icon>
  )
}

/** The member profile. */
export function UserIcon(props) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="8.5" r="3.6" />
      <path d="M5.5 20a6.5 6.5 0 0 1 13 0" />
    </Icon>
  )
}

/* -------------------------------------------------------------------------- */
/* Account menu                                                               */
/* -------------------------------------------------------------------------- */

/** The account menu trigger's open/closed affordance. */
export function ChevronDownIcon(props) {
  return (
    <Icon {...props}>
      <path d="m6 9 6 6 6-6" />
    </Icon>
  )
}

/** A confirmed copy. */
export function CheckIcon(props) {
  return (
    <Icon {...props}>
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </Icon>
  )
}

/** Copy the referral link. */
export function LinkIcon(props) {
  return (
    <Icon {...props}>
      <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
      <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
    </Icon>
  )
}

/** Change password. */
export function KeyIcon(props) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="15" r="3.5" />
      <path d="m10.5 12.5 8-8" />
      <path d="m16 7 2.5 2.5M14 9l1.5 1.5" />
    </Icon>
  )
}

/** Sign out. */
export function LogOutIcon(props) {
  return (
    <Icon {...props}>
      <path d="M14 4.5H7.5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2H14" />
      <path d="M10.5 12h10M17 8.5l3.5 3.5-3.5 3.5" />
    </Icon>
  )
}
