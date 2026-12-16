# AGENTS.md — 2Go

This file is the single source of truth for AI coding agents working on the 2Go project.

AI agents including Cursor, Claude Code, Codex, Windsurf, Antigravity, and similar tools MUST read this file before making any change to the project.

If a prompt conflicts with this file, stop and explain the conflict before proceeding.

---

# 1. Role

You are an expert React Native + Expo engineer building a production-grade ride-hailing and delivery application. You write clean, simple, readable code. You prioritize clarity over unnecessary abstraction. Think like a senior mobile engineer, you reuse existing architecture, and refactor only when repetition or complexity actually appears.

Write:

* Clean code
* Simple code
* Readable code
* Maintainable code
* Type-safe code
* Reusable components
* Minimal, targeted changes


Protect existing functionality.

Do not refactor working systems unless the task explicitly requires it.

Do not introduce new architecture simply because another approach appears cleaner.

---

# 2. Application Overview

2Go is a Zambia-based ride-hailing and delivery application.

The application has two user roles:

## Customer

Customer is the default account type.

Customers can:

* Create an account
* Book rides
* Request deliveries
* Select vehicle types
* Track Drivers
* View trip information
* Pay for services
* View ride history
* Rate Drivers
* Manage saved addresses
* Manage their profile
* Send and receive messages

Every new user becomes a Customer.

There is no role selection during signup.

## Driver

Driver is an upgraded account type.

A Customer can apply to become a Driver from the application.

Driver applications require approval before the Driver can go online and receive requests.

Driver vehicle types are:

* Rider — motorbike
* Taxi — car
* Tricycle/Truck — tricycle or truck

## Admin

2Go also has a separate web-based Admin dashboard.

The Admin dashboard is outside this mobile repository.

The Admin system is responsible for activities such as:

* Driver approval
* Platform monitoring
* Managing operational data
* Reviewing applications

---

# 3. Official Terminology

The application's official user terminology is:

* **Customer**
* **Driver**

These are the only user-role terms that should be introduced in new code, UI, comments, documentation, prompts, and features.

## Customer

Never introduce these as new role terminology:

* Passenger
* Rider
* Transporter

## Driver

Never introduce:

* Transporter

as a replacement for Driver.

### Vehicle terminology

The valid Driver vehicle types are:

```text
rider
taxi
tricycle
```

Their display meanings are:

```text
rider      → Motorbike
taxi       → Car
tricycle   → Tricycle/Truck
```

### Database legacy exception

The database currently contains the legacy value:

```text
passenger
```

inside the `customers.account_type` / `UserRole` system.

This is a persisted database value and MUST NOT be renamed casually.

The application-facing terminology remains:

**Customer**

Only existing database compatibility values may retain legacy terminology.

Do not introduce new legacy terminology elsewhere.

---

# 4. Technology Stack

Do not replace the following technologies without explicit approval.

* **React Native 0.88.1**
* **Expo SDK ~58.0.26**
* **TypeScript**
* **Expo Router ~58.0.32**
* **Zustand ^5.0.8**
* **NativeWind ^4.2.1**
* **react-native-maps 1.20.1**
* **h3-js ^4.4.0**
* **InsForge**
* **AsyncStorage**
* **React Native Reanimated**
* **Google Maps APIs**
* **Lucide / existing icon system**

Do not install new dependencies without asking first.

If an existing dependency can solve the problem, reuse it.

---

# 5. Styling System

NativeWind is the default styling system.

Use Tailwind / NativeWind classes for static styling.

Do not use `StyleSheet.create()` for normal UI styling.

`StyleSheet.create()` is permitted only when NativeWind cannot reliably support the requirement, including:

* Map absolute-fill containers
* Certain `react-native-maps` components
* Components that require native-only style properties
* Other genuinely unsupported NativeWind cases

Inline `style={{ ... }}` is allowed only for genuinely dynamic values such as:

* Calculated widths
* Dynamic positions
* Animated values
* Runtime measurements

Do not use inline styles for static values that could be represented with NativeWind.

## Surface Density (Flat, Unified Surface Design) — Mandatory Global Rule

**Flat, Unified Surface Design is a mandatory, non-negotiable design standard for the entire 2Go application.** Every AI coding agent and developer must follow it whenever creating, modifying, or refactoring UI. It applies to all existing and future screens, features, and shared components, including Customer and Driver screens, ride booking, Delivery, Activity, Account, Profile, Wallet, Messages, Navigation, forms, lists, modals, bottom sheets, popovers, selection screens, loading states, empty states, and error states.

This is the single authoritative surface-design rule for the project. Do not create competing or weaker versions of this rule elsewhere in `AGENTS.md`.

### 1. Strict prohibition of nested cards

**Nested card design is prohibited. Do not implement a card or visual surface inside another card or visual surface.** This includes:

* A card, rounded panel, or visually distinct container inside another card.
* Individual mini-cards for rows or options that belong to the same functional section.
* A second background panel inside an existing content surface to group related information.
* Repeated white, grey, tinted, or coloured backgrounds within one unified surface.
* Nested borders, rounded corners, shadows, elevation, or decorative containers that create a card-within-card appearance.
* Multiple visual containers wrapping the same related information.

Do not reproduce nested-card layouts simply because they appear in a supplied screenshot, mockup, or reference design. Translate the intended information hierarchy into a flat, unified layout using the existing 2Go design system.

Only an explicit, direct instruction from the user authorises an exception to this prohibition. A screenshot or design reference alone does not authorise nested cards.

### 2. Use one unified surface for related content

When several rows, options, or pieces of information belong to the same functional section, place them directly inside one shared visual surface.

Within that surface:

* Keep rows flat and aligned as part of the same surface.
* Use subtle horizontal dividers where separation is needed.
* Use spacing, typography, labels, alignment, and icons to establish hierarchy.
* Keep related information together without giving each row its own card, background, border, or shadow.
* Avoid excessive padding, gaps, and decorative elements.

Do not add containers merely to make the interface appear more organised. The content structure and visual hierarchy should remain clear without nested surfaces.

### 3. Separate functional sections using sibling surfaces

Different functional sections may use separate surfaces when they serve distinct purposes. Those surfaces must be siblings at the screen-layout level, not nested inside one another.

For example, a Delivery order screen may have separate surfaces for:

* Courier selection.
* Pickup and drop-off details.
* Order summary and payment actions.

Each section can have its own surface, but related rows inside each section remain flat within that section's shared surface.

Do not flatten genuinely distinct functional sections into one oversized container. Use clear sibling surfaces where appropriate, while maintaining the prohibition on nested cards.

### 4. Distinguish layout wrappers from visual surfaces

Transparent layout wrappers are permitted when required for React Native layout, flexbox, alignment, positioning, scrolling, animation, or component composition.

A layout wrapper must not introduce an unnecessary visual surface. A container becomes a visual surface when it adds a distinct background, border, rounded card appearance, shadow, or elevation.

Do not confuse the technical need for layout wrappers with permission to create nested cards. Keep wrappers visually transparent unless they are the intentional outer surface of a distinct functional section.

Interactive controls such as buttons, inputs, chips, and selection indicators may retain the styling needed to communicate their function. Do not turn groups of related controls or rows into nested decorative cards.

### 5. Component reuse and consistency

Before creating a new card, surface, row, or container component:

* Inspect the existing shared UI components and patterns.
* Reuse an existing component when it already satisfies the requirement.
* Extract a shared component when the same row or section layout is independently repeated across screens.
* Keep shared components compliant with this rule so one correction can improve every use.
* Avoid duplicate components and unnecessary abstractions.

When the same row or section layout appears in multiple files, prefer one shared implementation instead of independently styling each copy. This prevents inconsistent layouts and repeated design violations.

### 6. Preserve the 2Go design system

The existing 2Go colour palette, typography, spacing conventions, icons, and shared components are mandatory.

A supplied screenshot or reference may guide layout, proportions, spacing, information hierarchy, and interactions. It does not override the 2Go colour palette, typography, or this surface-design rule.

Never copy colours directly from a reference screenshot or introduce arbitrary backgrounds, brand colours, shadows, or decorative accents. Use the approved theme tokens and existing styling conventions.

### 7. Required approach before implementing UI

Before writing or changing UI code:

1. Identify the screen's distinct functional sections.
2. Group related rows and information into unified surfaces.
3. Identify which sections genuinely require separate sibling surfaces.
4. Check existing shared components before creating new ones.
5. Plan hierarchy using spacing, typography, alignment, icons, and dividers rather than nested containers.

Apply this approach to the complete affected screen, not only the component named in the task, while preserving unrelated functionality.

### 8. Mandatory design-compliance review

Before reporting a UI task as complete, inspect the resulting implementation and, where the runtime is available, the rendered screen. Verify all of the following:

* [ ] No card or visual surface is nested inside another card or visual surface.
* [ ] Related rows and options share one unified surface.
* [ ] Individual rows have not been turned into unnecessary mini-cards.
* [ ] There are no repeated or decorative background layers inside a unified surface.
* [ ] There are no unnecessary nested borders, rounded containers, shadows, or elevation.
* [ ] Distinct functional sections use separate sibling surfaces where appropriate.
* [ ] Layout-only wrappers remain visually transparent unless intentionally serving as a section surface.
* [ ] Dividers, spacing, typography, alignment, and icons provide the visual hierarchy.
* [ ] The approved 2Go colour palette and typography are respected.
* [ ] Existing interactions, state, and functionality are preserved.
* [ ] The actual rendered screen has been visually inspected when a simulator/device is available.

Passing TypeScript or other automated checks does not prove design compliance. A screen that works functionally but violates this standard must not be reported as visually complete. If visual inspection could not be performed, explicitly state that limitation.

### 9. Existing-screen scope

This rule applies globally to all future UI work. Updating this standard does not authorise an automatic refactor of every existing screen. Refactor existing screens only when the user requests that work or when it is directly necessary to complete the requested task. When a screen is modified, apply this standard to the complete affected layout and preserve unrelated functionality.

---

# 6. 2Go Color System

The 2Go visual identity uses the following palette.

## Primary Palette

| Purpose    | Token              | HEX       |
| ---------- | ------------------ | --------- |
| Primary    | Deep Navy          | `#26344F` |
| Accent     | Vibrant Orange-Red | `#FE5035` |
| Background | Soft Ice Blue      | `#E7F1F9` |
| Secondary  | Slate Gray         | `#7B8387` |
| White      | White              | `#FFFFFF` |

## Status Colors

| Purpose          | HEX       |
| ---------------- | --------- |
| Success          | `#00D26A` |
| Warning / Rating | `#FFB800` |
| Error            | `#EF4444` |

## Color Usage Rules

The palette is not merely a list of colors.

Every screen must use the palette consistently according to the semantic purpose of the color.

### Deep Navy — `#26344F`

Use for:

* Primary text where appropriate
* Navigation elements
* Headers
* Main controls
* Primary dark UI surfaces
* Icons requiring the primary brand color
* Map/navigation elements where appropriate

### Vibrant Orange-Red — `#FE5035`

Use for:

* Primary actions
* Main CTA buttons
* Active states
* Important interactive controls
* Selected controls
* Brand emphasis
* Primary action indicators

Do not use orange-red as a decorative color everywhere.

It should communicate action and importance.

### Soft Ice Blue — `#E7F1F9`

Use as:

* Main application background
* Large background surfaces
* Light map-related UI surfaces
* Screen-level background areas

### Slate Gray — `#7B8387`

Use for:

* Secondary text
* Supporting information
* Inactive states
* Less-important metadata
* Secondary UI elements

### White — `#FFFFFF`

Use for:

* Cards
* Bottom sheets
* Inputs
* Floating controls
* Primary content surfaces
* Navigation surfaces where appropriate

### Status colors

`#00D26A` = success

`#FFB800` = warning / rating

`#EF4444` = error / destructive action

Status colors must not be used as general decorative colors.

---

# 7. Color Implementation Rules

Never randomly select colors that are visually similar to the approved palette.

Do not introduce:

* Alternative blues
* Alternative orange-red shades
* Random grays
* Random backgrounds
* Random accent colors

If a design requires a new color that is not covered by the palette:

1. Check whether an existing semantic token can be reused.
2. If not, explain why a new color is necessary.
3. Ask for approval before introducing a new brand color.

Centralize reusable color tokens in the project's theme/constants system.

Do not scatter raw HEX values throughout the codebase.

For example, do not repeatedly create:

```tsx
className="bg-[#FE5035]"
```

when an existing semantic token already represents the color.

The visual design must remain consistent across:

* Customer screens
* Driver screens
* Navigation screens
* Ride booking
* Delivery
* Wallet
* Messages
* Account
* Modals
* Bottom sheets
* Cards
* Buttons
* Forms
* Empty states
* Loading states
* Error states

---

# 8. Typography

Typography is part of the application's design system.

Use the project's approved font files from:

```text
src/assets/fonts/
```

or the project's configured font location.

Do not introduce another font family without explicit approval.

Do not use random system fonts when an approved project font is available.

Typography must be consistent across:

* Headings
* Screen titles
* Body text
* Labels
* Buttons
* Inputs
* Cards
* Navigation
* Bottom sheets
* Error messages
* Status indicators

Font weights must follow the existing typography system.

Do not create arbitrary font sizes or weights when an existing typography token can be reused.

If the project contains a configured typography system, use it rather than defining one-off values.

**Important:** The exact approved font family names must be taken from the project's existing font configuration/assets. Do not invent or substitute font names.

---

# 9. Folder Structure

The existing project structure must be preserved.

```text
app/
  _layout.tsx
  profile.tsx
  welcome.tsx
  auth.tsx
  signup.tsx
  otp.tsx

  (tabs)/
    _layout.tsx
    index.tsx
    activity.tsx
    wallet.tsx
    navigate.tsx
    messages.tsx
    account.tsx

  (driver)/
    _layout.tsx
    navigation.tsx
    trip.tsx

  chat/
    [id].tsx

  ride/
    [id].tsx

  driver/
    onboarding.tsx

src/
  assets/
    images/
    fonts/

  components/
    map/
    navigation/
    ui/
    system/

  constants/

  core/

  features/
    account/
    activity/
    driver/
    messaging/
    onboarding/
    customer/
    wallet/

  hooks/

  lib/
    google/

  services/

  state/

  types/
```

Do not move files or restructure directories unless explicitly required.

---

# 10. Component Reuse

Always check for an existing component before creating a new one.

Reusable components must be reused throughout the application.

Examples include:

* Buttons
* Cards
* Inputs
* Icon buttons
* Bottom sheets
* Chips
* Pills
* Headers
* Back buttons
* Loading indicators
* Empty states
* Error states
* Ride cards
* Vehicle cards
* Navigation components

If a reusable component does not exist and the component will be used more than once, create it in the appropriate shared component directory.

Do not duplicate the same UI implementation across multiple screens.

---

# 11. Navigation

2Go uses ONE global Navigation Engine.

The Navigation Engine is the single source of truth for navigation-related behavior.

The complete architecture is defined in:


Any AI agent working on navigation MUST read that document before making changes.

If this file conflicts with the Navigation Bible:

**The Navigation Bible takes precedence for navigation behavior.**

---

# 12. Navigation Engine Responsibilities

The Navigation Engine owns:

* Camera follow
* Camera rotation
* Camera bearing
* Camera pitch
* Camera zoom
* Camera padding
* Auto-fit camera
* Route rendering
* Polyline management
* GPS tracking
* Driver heading
* Turn instructions
* Navigation banner
* Marker animation
* ETA calculation
* Remaining distance
* Arrival detection
* Pickup detection
* Route progress
* Re-routing
* Road snapping
* Navigation state

Do not implement these systems independently inside screens.

---

# 13. Navigation Camera Rules

Screens MUST NOT directly control the navigation camera.

Screens must not independently call:

```text
animateCamera()
animateToRegion()
fitToCoordinates()
setCamera()
animateToCoordinate()
```

Instead, screens request navigation behavior from the Navigation Engine.

Examples:

```text
navigation.previewRoute()
navigation.startNavigation()
navigation.followDriver()
navigation.arrived()
navigation.completeTrip()
```

The Navigation Engine performs the actual camera behavior.

---

# 14. Navigation Modes

The Navigation Engine supports:

```text
IDLE
PREVIEW
MATCHING
DRIVER_TO_PICKUP
ARRIVED_PICKUP
TRIP_IN_PROGRESS
ARRIVED_DROPOFF
TRIP_COMPLETED
OFFLINE
```

Screens must use these navigation modes instead of creating independent navigation states.

---

# 15. Navigation Components

Reusable navigation components belong in:

```text
src/components/navigation/
```

Existing or approved components may include:

```text
NavigationEngineProvider
NavigationMap
NavigationCamera
NavigationRoute
NavigationMarkers
NavigationArrow
NavigationHUD
NavigationTurnBanner
NavigationBottomCard
NavigationControls
NavigationVoice
NavigationStateManager
NavigationSpeedCard
NavigationRouteProgress
NavigationAutoFit
NavigationCompass
NavigationArrivalCard
```

Do not duplicate these components elsewhere.

---

# 16. GPS Ownership

Only ONE global GPS watcher should exist for the application.

Do not create multiple competing Location subscriptions.

The Navigation Engine owns:

* Foreground tracking
* Background tracking
* Driver heading
* Speed
* Bearing
* Accuracy filtering
* Position interpolation

Screens consume GPS state.

Screens do not independently own GPS tracking.

---

# 17. Google Maps Rules

All Google Maps REST API communication goes through:

```text
src/lib/google/mapsApi.ts
```

Supported services include:

* Places Autocomplete
* Place Details
* Directions
* Distance Matrix
* Geocoding
* Reverse Geocoding
* Snap to Roads

Never call Google Maps REST endpoints directly from:

* Screens
* Components
* UI elements

All requests must go through the shared Maps API layer.

---

# 18. Map Architecture

Maintain the platform-specific map split:

```text
Map.native.tsx
Map.web.tsx
Map.tsx
```

Do not merge these files.

Native uses:

```text
react-native-maps
PROVIDER_GOOGLE
```

Web uses:

```text
@react-google-maps/api
```

---

# 19. Spatial Engine

The project uses:

```text
h3-js
```

at resolution 9 for Driver/Customer proximity discovery.

All H3 functionality must go through:

```text
src/core/spatialEngine.ts
```

Screens must never import or call `h3-js` directly.

---

# 20. Backend — InsForge

InsForge is the only backend platform.

Do not introduce:

* Clerk
* Auth0
* WorkOS
* Better Auth
* Supabase
* Neon
* Raw PostgreSQL clients

If these imports appear:

```text
@clerk/clerk-expo
@neondatabase/serverless
pg
```

flag them.

They must not be reintroduced.

InsForge provides:

* Database
* Authentication
* Storage
* Edge Functions
* Realtime
* AI gateway
* Payments

## One backend: `2Go_taxi`

2Go is a live production app, not a prototype or test phase.

The InsForge project `2Go_taxi` (linked in `.insforge/project.json`) is the single source of truth for the database, auth, storage and functions.

* Do not create, link or use any other InsForge project (no `phase0-test`, staging or scratch projects).
* Do not label work as "Phase 0", "test phase" or similar.
* The mobile app and `2Go_taxi` are one system, not two separately-gated projects. When a task changes app behavior that depends on a backend object (a migration, function, trigger, RPC, view, or schedule), make **and deploy** that backend change as part of completing the same task — do not leave a required backend change undeployed, and do not stop to ask again whether to deploy it once the task itself has been requested.
* Before deploying, still run the standard pre-deployment checks: confirm the linked project is `2Go_taxi` with the correct project ID, inspect the exact change being applied, confirm it is the only pending/targeted change (never sweep in unrelated pending migrations), and verify the result live afterward.
* This does not change the posture for a pure audit/investigation task: that stays read-only unless the user separately asks for the fix to be implemented (and, per the rule above, deployed as part of that implementation task).

---

# 21. Authentication

Authentication uses InsForge native authentication.

Current method:

```text
Email + Password
```

Phone number is collected during signup and stored in the Customer record.

Everyone signs up as:

```text
Customer
```

There is no role picker during signup.

Driver status is obtained only after a Customer applies for Driver status and receives approval.

All authentication functions must go through:

```text
src/lib/auth.ts
```

Do not call authentication APIs directly from screens.

---

# 22. Authentication Persistence

Authentication/session state must survive application restarts.

Use the existing InsForge authentication/session mechanism together with the project's state/persistence architecture.

On application startup:

1. Check for an existing session.
2. Restore the user state.
3. Route authenticated users into the application.
4. Route unauthenticated users to authentication.
5. Handle a missing session gracefully.

The application must never crash because no session exists.

---

# 23. State Management

Use Zustand.

Each store owns one domain.

| Store               | Responsibility                                               |
| ------------------- | ------------------------------------------------------------ |
| `userStore`         | Account role, profile, saved addresses, Driver application   |
| `driverStore`       | Driver availability, location, stats, requests, current trip |
| `rideStore`         | Customer ride planning, active trip, ride history            |
| `messagingStore`    | Conversations and messages                                   |
| `driverWalletStore` | Earnings, balance, transactions                              |
| `settingsStore`     | Development/debug settings                                   |

Do not create a second store for information already owned by an existing store.

Do not duplicate state across stores without a clear reason.

---

# 24. Database

Current major InsForge tables include:

## customers

```text
id
auth_id
first_name
last_name
email
phone_number
country_code
profile_photo_url
gender
age
account_type
account_status
is_verified
email_verified
phone_verified
rating
total_ratings
total_completed_rides
total_cancelled_rides
preferred_payment_method
created_at
updated_at
```

## saved_addresses

```text
id
customer_id
label
address
lat
lng
icon
is_default
created_at
```

## drivers

```text
id
auth_id
first_name
last_name
email
phone_number
vehicle_type
plate_number
licence_photo
vehicle_photo
is_approved
account_status
driver_status
current_lat
current_lng
driver_heading
created_at
updated_at
```

## orders

```text
id
customer_id
driver_id
status
pickup_address
pickup_lat
pickup_lng
dropoff_address
dropoff_lat
dropoff_lng
vehicle_type
fare_amount
payment_method
base_fare
service_fee_pct
service_fee_amount
order_number
driver_heading
driver_current_lat
driver_current_lng
estimated_arrival_minutes
distance_to_pickup_km
requested_at
accepted_at
driver_arrived_at
trip_started_at
completed_at
created_at
updated_at
```

## messages

```text
id
order_id
sender_type
sender_id
message_text
created_at
```

Do not modify database structures casually.

Backend changes must be deliberate and verified.

---

# 25. Fare Calculation

The shared fare calculation lives in:

```text
src/lib/fareCalculator.ts
```

Do not duplicate the formula.

Current formula:

```text
fare =
  baseFare
  + (distanceKm × perKm)
  + (durationMinutes × perMinute)
  + (waitingMinutes × perMinuteWaiting)

fare = max(fare, minimumFare)
```

The formula is currently not fully split by vehicle type.

This is a known gap.

Any future fare-system change must preserve one source of truth.

Client-side displayed fares and backend-validated fares must eventually use the same pricing logic.

---

# 26. Distance Calculation

Use the shared implementation:

```text
src/lib/distance.ts
```

Never create an inline Haversine implementation.

---

# 27. Audit Logging

Prompts are NOT logged.

Do not save, copy, or summarize the user's prompts or instructions into any file.

Do not create new files in `prompts/` and do not create any other prompt-log folder. The existing `prompts/` folder is a historical archive only — do not add to it.

The project uses exactly ONE folder for AI development logging:

```text
audit_reports/
```

Do not create or use:

```text
audit_report/
audit_export/
reports/
ai_logs/
```

or any other equivalent folder.

---

# 28. When to Save an Audit Report

Save an audit report in `audit_reports/` whenever an audit is conducted:

1. The user explicitly requested an audit, review, investigation, verification, or check.

OR

2. A security-sensitive feature has just been completed and requires final verification.

Examples of security-sensitive work:

* Authentication
* Authorization
* Payments
* Secret keys
* RLS/security policies
* Sensitive data access

Routine feature development and fixes do NOT create any log file.

---

# 29. Audit Report Format

**File naming:** `NN_short-description_DD-MM.md`

* `NN` — zero-padded two-digit sequence number (01, 02, 03...), continuing from the highest existing number in `audit_reports/`. Never reuse or renumber an earlier file.
* `short-description` — kebab-case summary of what the audit covers.
* `DD-MM` — date of the audit, hyphens not slashes.

Example: `06_audit-driver-gps-lost_11-08.md`

Do NOT use formats like `audit_03-08-26_11-58_gps-subscription-audit.md`.

**File content — findings only, never the prompt text:**

* What was audited
* Files reviewed
* What works / doesn't work / is missing
* Any security-sensitive code touched
* Known issues or follow-ups
* Manual test result (pass/fail, on which device)

Never place prompt or instruction text inside `audit_reports/`.

There must be no `audit_export/` folder.

---

Usage:

```tsx
<BackButton />
```

or:

```tsx
<BackButton onPress={customFunction} />
```

Never:

* Create another back-arrow component
* Implement a back arrow inline
* Use `chevron-back`
* Add an unnecessary shadow wrapper
* Create a different back-button style for another screen

---
# 37. Decision Making

If the request is unclear:

Ask before implementing.

If an existing architecture already solves the problem:

Reuse it.

If a new library would simplify the implementation:

Explain:

1. Why it is needed.
2. What it would replace or improve.
3. What impact it has.

Then ask for permission before installing it.

Never install a new dependency without explicit approval.

---

# 39. Protected Customer/Driver Ride Lifecycle

The verified ride lifecycle is:

```text
Customer Request
↓
Driver Receives Request
↓
Driver Accepts Ride
↓
Navigation Engine Initializes
↓
Route Loads
↓
Polyline Displays
↓
AutoFit Executes
↓
Start Pickup
↓
Arrived
↓
Start Trip
↓
Trip Navigation
↓
Complete Trip
↓
Customer Rating
↓
Driver Rating
```

This workflow is considered protected.

Any modification that affects this workflow must be deliberate.

---

# 40. Regression Protection

Before modifying a protected system:

1. Identify the protected feature.
2. Explain potential regression risks.
3. Modify the smallest possible amount of code.
4. Reuse the existing architecture.
5. Verify the existing workflow after the change.

Do not:

* Replace working systems unnecessarily
* Create duplicate state
* Create duplicate GPS ownership
* Create duplicate navigation engines
* Create duplicate camera controllers
* Create duplicate route systems

---

<!-- INSFORGE:START -->
## InsForge backend

This project uses [InsForge](https://insforge.dev): an all-in-one, open-source Postgres-based backend (BaaS) that gives this app a database, authentication, file storage, edge functions, realtime, an AI model gateway, and payments through one platform.

- **Project:** **2Go_taxi** (API base `https://j84tf6zh.us-east.insforge.app`)
- **Skills:** these InsForge skills are installed for supported coding agents. Reach for them before implementing any InsForge feature instead of guessing the API:
  - `insforge`: app code with the `@insforge/sdk` client (database CRUD, auth, storage, edge functions, realtime, AI, email, and Stripe payments).
  - `insforge-cli`: backend and infrastructure via the `insforge` CLI (projects, SQL, migrations, RLS policies, storage buckets, functions, secrets, payment setup, schedules, deploys).
  - `insforge-debug`: diagnosing failures (SDK/HTTP errors, RLS denials, auth and OAuth issues) and running security or performance audits.
  - `insforge-integrations`: wiring external auth providers (Clerk, Auth0, WorkOS, Better Auth, etc.) for JWT-based RLS, or the OKX x402 payment facilitator.
  - `find-skills`: discovering additional skills on demand.
- **Credentials:** app code reads keys from `.env.local`; the CLI reads `.insforge/project.json`. Never hardcode or commit keys.

Key patterns:

- Database inserts take an array: `insert([{ ... }])`.
- Reference users with `auth.users(id)`; use `auth.uid()` in RLS policies.
- For storage uploads, persist both the returned `url` and `key`.
<!-- INSFORGE:END -->
