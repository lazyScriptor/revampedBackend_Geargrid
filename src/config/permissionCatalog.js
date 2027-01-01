// The one list of every permission code GearGrid checks.
//
// Everything that needs the list reads it from here: new-shop provisioning, the tenant migration
// that brings existing shops up to date, the permissions matrix reply, and the tests that fail when
// a code checked anywhere in the server or the app is missing.
//
// To add a permission: add a row below, add a tenant migration that calls `syncPermissionCatalog`
// (migrations/lib/permissionSync.js), and run the tests. To change a label or description: edit it
// here and add a migration that calls `syncPermissionCatalog` again (it only updates text and
// inserts what is missing; it never changes who holds what).
//
// Row fields
//   code      the string the server and the app check
//   group     key of a group below
//   en / si   short label (a few words)
//   den / dsi one-line description of what the permission lets someone do
//   risk      true for codes that move money, delete, back-date, or expose private data
//   enforced  false when nothing checks this code yet (it stays in the list because shops hold it)

export const PERMISSION_GROUPS = [
  { key: "bills", en: "Bills & POS", si: "බිල්පත් සහ POS" },
  { key: "payments", en: "Payments & discounts", si: "ගෙවීම් සහ වට්ටම්" },
  { key: "returns", en: "Returns", si: "ආපසු භාර ගැනීම්" },
  { key: "customers", en: "Customers", si: "පාරිභෝගිකයන්" },
  { key: "equipment", en: "Equipment & categories", si: "උපකරණ සහ කාණ්ඩ" },
  { key: "maintenance", en: "Maintenance", si: "නඩත්තුව" },
  { key: "retail", en: "Retail & stock", si: "සිල්ලර සහ තොග" },
  { key: "collections", en: "Collections & calls", si: "අය කිරීම් සහ ඇමතුම්" },
  { key: "phone", en: "Phone app & devices", si: "දුරකථන යෙදුම සහ උපාංග" },
  { key: "messages", en: "Messages (WhatsApp)", si: "පණිවිඩ (WhatsApp)" },
  { key: "activity", en: "Activity & approvals", si: "ක්‍රියාකාරකම් සහ අනුමැතිය" },
  { key: "reports", en: "Reports & accounting", si: "වාර්තා සහ ගිණුම්කරණය" },
  { key: "locker", en: "Cash locker", si: "මුදල් ලාච්චුව" },
  { key: "staff", en: "Staff, roles & permissions", si: "කාර්ය මණ්ඩලය, භූමිකා සහ අවසර" },
  { key: "settings", en: "Settings & locations", si: "සැකසුම් සහ ස්ථාන" },
  { key: "data", en: "Data import & export", si: "දත්ත ආයාත සහ අපනයන" },
  { key: "legacy", en: "Reports, collections & settlement (legacy access)", si: "වාර්තා, අය කිරීම් සහ බේරුම් කිරීම (පැරණි ප්‍රවේශය)" },
];

// Group for codes a shop holds that this list does not know (kept visible, never hidden).
export const OTHER_GROUP = { key: "other", en: "Other (not in the list)", si: "වෙනත් (ලැයිස්තුවේ නැත)" };

const P = (code, group, en, si, den, dsi, extra = {}) => ({ code, group, en, si, den, dsi, risk: false, enforced: true, ...extra });
const R = { risk: true };
const NOT_CHECKED = { enforced: false };

export const PERMISSION_CATALOG = [
  // ── Bills & POS ──────────────────────────────────────────────────────────────
  P("invoice:view", "bills", "See bills", "බිල්පත් බලන්න", "Open the bill list and bill details.", "බිල්පත් ලැයිස්තුව සහ බිල්පත් විස්තර විවෘත කරන්න."),
  P("invoice:create", "bills", "Make bills", "බිල්පත් සාදන්න", "Dispatch equipment and create new rental bills at the POS.", "POS හි උපකරණ නිකුත් කර නව කුලී බිල්පත් සාදන්න."),
  P("invoice:edit", "bills", "Edit bills", "බිල්පත් සංස්කරණය", "Change a bill after it was made, including the settlement screen.", "සාදා අවසන් බිල්පතක් වෙනස් කරන්න; බේරුම් කිරීමේ තිරය ද ඇතුළුව."),
  P("invoice:delete", "bills", "Delete bills (no payment)", "බිල්පත් මකන්න (ගෙවීමක් නැති)", "Delete a bill that has no payment recorded.", "ගෙවීමක් සටහන් වී නැති බිල්පතක් මකන්න.", R),
  P("invoice:delete:any", "bills", "Delete any bill", "ඕනෑම බිල්පතක් මකන්න", "Delete a bill even when it already has payments.", "ගෙවීම් ඇති බිල්පතක් වුවද මකන්න.", R),
  P("invoice:restore", "bills", "Restore deleted bills", "මකූ බිල්පත් ප්‍රතිස්ථාපනය", "Bring back deleted bills and open the deleted-bills report.", "මකා දැමූ බිල්පත් නැවත ගෙන ඒම සහ මකූ බිල්පත් වාර්තාව බැලීම.", R),
  P("invoice:print_log:view", "bills", "See print log", "මුද්‍රණ ලොගය බලන්න", "See who printed which bill and when (Print Audit).", "කවුරු කුමන බිල්පත කවදා මුද්‍රණය කළාදැයි බලන්න (මුද්‍රණ විගණනය)."),
  P("invoice:signature:view", "bills", "See bill signatures", "බිල්පත් අත්සන් බලන්න", "Open the customer signature on a bill.", "බිල්පතක පාරිභෝගික අත්සන විවෘත කරන්න."),
  P("invoice:signature:request", "bills", "Ask for a signature", "අත්සන ඉල්ලන්න", "Ask the customer to sign on the shop phone or tablet.", "ගබඩා දුරකථනයේ හෝ ටැබ්ලටයේ අත්සන් කරන ලෙස පාරිභෝගිකයාගෙන් ඉල්ලන්න."),
  P("user:signature:manage_own", "bills", "Save own signature", "තමන්ගේ අත්සන සුරකින්න", "Keep the staff member's own signature for printing on bills.", "බිල්පත්වල මුද්‍රණය කිරීමට සේවකයාගේ අත්සන තබා ගන්න.", NOT_CHECKED),
  P("rental_history:view", "bills", "Rental history", "කුලී ඉතිහාසය", "Reserved for the rental history page, which today follows the legacy access below.", "කුලී ඉතිහාස පිටුව සඳහා වෙන් කර ඇත; දැනට එය පහත පැරණි ප්‍රවේශය අනුගමනය කරයි.", NOT_CHECKED),

  // ── Payments & discounts ─────────────────────────────────────────────────────
  P("invoice:action:add_payment", "payments", "Take payments", "ගෙවීම් ලබාගන්න", "Record a payment against a bill.", "බිල්පතකට ගෙවීමක් සටහන් කරන්න.", R),
  P("invoice:field:edit_discount", "payments", "Give bill discounts", "බිල්පත් වට්ටම් දෙන්න", "Add a discount to a bill, or take some off, with a reason.", "හේතුවක් සමඟ බිල්පතකට වට්ටමක් එකතු කරන්න හෝ අඩු කරන්න.", R),
  P("invoice:field:edit_transport_fee", "payments", "Change transport fee", "ප්‍රවාහන ගාස්තුව වෙනස් කරන්න", "Add to the transport fee on a bill, or take some off, with a reason.", "හේතුවක් සමඟ බිල්පතක ප්‍රවාහන ගාස්තුවට එකතු කරන්න හෝ අඩු කරන්න.", R),
  P("invoice:action:send_reminder", "payments", "Send payment reminders", "ගෙවීම් සිහි කැඳවීම් යවන්න", "Reserved: email payment reminders. WhatsApp reminders use the Messages group.", "වෙන් කර ඇත: ගෙවීම් සිහි කැඳවීම් විද්‍යුත් තැපැල් කිරීම. WhatsApp සිහි කැඳවීම් පණිවිඩ කණ්ඩායමට අයත් වේ.", NOT_CHECKED),

  // ── Returns ──────────────────────────────────────────────────────────────────
  P("invoice:action:process_return", "returns", "Take returns", "ආපසු භාර ගන්න", "Receive equipment back, charge damage and late fees, and settle the deposit.", "උපකරණ ආපසු භාර ගැනීම, හානි සහ ප්‍රමාද ගාස්තු අය කිරීම සහ තැන්පතුව බේරුම් කිරීම.", R),
  P("retail:return", "returns", "Take retail returns", "සිල්ලර ආපසු භාර ගන්න", "Return sold retail items and refund them.", "විකුණූ සිල්ලර භාණ්ඩ ආපසු භාර ගෙන මුදල් ආපසු දෙන්න.", R),

  // ── Customers ────────────────────────────────────────────────────────────────
  P("customer:view", "customers", "See customers", "පාරිභෝගිකයන් බලන්න", "Open the customer list and customer details.", "පාරිභෝගික ලැයිස්තුව සහ විස්තර විවෘත කරන්න."),
  P("customer:create", "customers", "Add customers", "පාරිභෝගිකයන් එක් කරන්න", "Add a new customer.", "නව පාරිභෝගිකයෙකු එක් කරන්න."),
  P("customer:edit", "customers", "Edit and remove customers", "පාරිභෝගිකයන් සංස්කරණය සහ ඉවත් කිරීම", "Change customer details. This also lets them delete a customer.", "පාරිභෝගික විස්තර වෙනස් කරන්න. මෙයින් පාරිභෝගිකයෙකු මැකීමට ද හැකිය.", R),
  P("customer:bulk_edit", "customers", "Edit many customers", "පාරිභෝගිකයන් රැසක් සංස්කරණය", "Change several customers at once in the sheet.", "පත්‍රිකාවේ පාරිභෝගිකයන් කිහිප දෙනෙකු එකවර වෙනස් කරන්න."),
  P("customer:delete", "customers", "Delete customers", "පාරිභෝගිකයන් මකන්න", "Not checked today: deleting a customer follows Edit and remove customers.", "දැනට පරීක්ෂා නොකෙරේ: පාරිභෝගිකයෙකු මැකීම «සංස්කරණය සහ ඉවත් කිරීම» අනුගමනය කරයි.", NOT_CHECKED),
  P("customer:tier_override", "customers", "Override customer tier", "පාරිභෝගික මට්ටම අභිබවා යාම", "Pin or unpin a customer's tier manually.", "පාරිභෝගිකයෙකුගේ මට්ටම අතින් සවි කිරීම හෝ ඉවත් කිරීම.", R),

  // ── Equipment & categories ───────────────────────────────────────────────────
  P("equipment:view", "equipment", "See equipment", "උපකරණ බලන්න", "Open the equipment list and details.", "උපකරණ ලැයිස්තුව සහ විස්තර විවෘත කරන්න."),
  P("equipment:create", "equipment", "Add equipment", "උපකරණ එක් කරන්න", "Add new equipment.", "නව උපකරණ එක් කරන්න."),
  P("equipment:edit", "equipment", "Edit equipment", "උපකරණ සංස්කරණය", "Change equipment details, prices and photos.", "උපකරණ විස්තර, මිල සහ ඡායාරූප වෙනස් කරන්න."),
  P("equipment:bulk_edit", "equipment", "Edit many equipment", "උපකරණ රැසක් සංස්කරණය", "Change several items at once in the sheet.", "පත්‍රිකාවේ අයිතම කිහිපයක් එකවර වෙනස් කරන්න."),
  P("equipment:delete", "equipment", "Delete equipment", "උපකරණ මකන්න", "Delete or archive equipment.", "උපකරණ මකන්න හෝ ලේඛනගත කරන්න.", R),
  P("category:view", "equipment", "See categories", "කාණ්ඩ බලන්න", "Open equipment categories.", "උපකරණ කාණ්ඩ විවෘත කරන්න."),
  P("category:create", "equipment", "Add categories", "කාණ්ඩ එක් කරන්න", "Create categories, also while adding equipment.", "කාණ්ඩ සාදන්න; උපකරණ එක් කරන විටත්."),
  P("category:edit", "equipment", "Edit categories", "කාණ්ඩ සංස්කරණය", "Rename and reorganise categories.", "කාණ්ඩ නැවත නම් කර නැවත සංවිධානය කරන්න."),
  P("category:delete", "equipment", "Delete categories", "කාණ්ඩ මකන්න", "Delete a category.", "කාණ්ඩයක් මකන්න.", R),

  // ── Maintenance ──────────────────────────────────────────────────────────────
  P("defect:view", "maintenance", "See defects", "දෝෂ බලන්න", "Open the maintenance and defect log.", "නඩත්තු සහ දෝෂ ලොගය විවෘත කරන්න."),
  P("defect:create", "maintenance", "Report defects", "දෝෂ වාර්තා කරන්න", "Log a damaged or faulty item.", "හානි වූ හෝ දෝෂ සහිත අයිතමයක් සටහන් කරන්න."),
  P("defect:assign_technician", "maintenance", "Assign technicians", "කාර්මිකයන් පවරන්න", "Give a defect to a technician.", "දෝෂයක් කාර්මිකයෙකුට පවරන්න."),
  P("defect:resolve", "maintenance", "Close defects", "දෝෂ නිරාකරණය", "Mark a defect repaired or written off.", "දෝෂයක් අලුත්වැඩියා කළ බව හෝ කපා හැරි බව සලකුණු කරන්න."),

  // ── Retail & stock ───────────────────────────────────────────────────────────
  P("retail:view", "retail", "See retail", "සිල්ලර බලන්න", "Open retail products, stock levels and history.", "සිල්ලර නිෂ්පාදන, තොග මට්ටම් සහ ඉතිහාසය විවෘත කරන්න."),
  P("retail:sell", "retail", "Sell retail items", "සිල්ලර භාණ්ඩ විකුණන්න", "Sell retail items on POS bills.", "POS බිල්පත්වල සිල්ලර භාණ්ඩ විකුණන්න."),
  P("retail:price_override", "retail", "Change retail price", "සිල්ලර මිල වෙනස් කරන්න", "Sell an item at a different price on a bill.", "බිල්පතක අයිතමයක් වෙනත් මිලකට විකුණන්න.", R),
  P("retail:discount", "retail", "Give retail discounts", "සිල්ලර වට්ටම් දෙන්න", "Discount a retail line or the whole bill.", "සිල්ලර පේළියකට හෝ මුළු බිල්පතටම වට්ටමක් දෙන්න.", R),
  P("retail:add_unlisted", "retail", "Add unlisted items", "ලැයිස්තුවේ නැති අයිතම එක් කරන්න", "Add an item that is not in the catalogue at the POS counter.", "නාමාවලියේ නැති අයිතමයක් POS කවුන්ටරයේ දී එක් කරන්න."),
  P("retail:confirm_unlisted", "retail", "Confirm unlisted items", "ලැයිස්තුවේ නැති අයිතම තහවුරු", "Link, create or confirm unlisted sales on the Manager desk.", "කළමනාකරු මේසයේ දී නාමාවලියේ නැති විකුණුම් සම්බන්ධ කිරීම, සෑදීම හෝ තහවුරු කිරීම."),
  P("retail:product_manage", "retail", "Manage products", "නිෂ්පාදන කළමනාකරණය", "Create, edit and archive products, categories, brands and families.", "නිෂ්පාදන, කාණ්ඩ, වෙළඳ නාම සහ පවුල් සාදන්න, සංස්කරණය කරන්න සහ ලේඛනගත කරන්න."),
  P("retail:stock_receive", "retail", "Receive stock", "තොග භාර ගන්න", "Receive stock deliveries.", "තොග බෙදාහැරීම් භාර ගන්න."),
  P("retail:stock_adjust", "retail", "Adjust stock", "තොග ගැලපීම", "Adjust stock, record counts and opening stock.", "තොග ගැලපීම, ගණන් කිරීම් සහ ආරම්භක තොග සටහන් කරන්න.", R),
  P("retail:backdate", "retail", "Back-date stock", "තොග ලේඛන පසු දිනයට", "Post stock documents dated in the past.", "අතීත දිනයකින් තොග ලේඛන පළ කරන්න.", R),
  P("retail:cost_view", "retail", "See costs and margins", "පිරිවැය සහ ලාභ ආන්තික බලන්න", "See what items cost and the profit on them.", "අයිතමවල පිරිවැය සහ ඒවායේ ලාභය බලන්න.", R),
  P("retail:reports", "retail", "Retail reports", "සිල්ලර වාර්තා", "Reserved: retail sales, stock and profit reports.", "වෙන් කර ඇත: සිල්ලර විකුණුම්, තොග සහ ලාභ වාර්තා.", NOT_CHECKED),

  // ── Collections & calls ──────────────────────────────────────────────────────
  P("calls:view", "collections", "See calls", "ඇමතුම් බලන්න", "See call briefs, the call history and the calls report.", "ඇමතුම් සාරාංශ, ඇමතුම් ඉතිහාසය සහ ඇමතුම් වාර්තාව බලන්න."),
  P("calls:listen", "collections", "Listen to recordings", "පටිගත කිරීම් ඇසීම", "Play back recorded phone calls.", "පටිගත කළ දුරකථන ඇමතුම් ධාවනය කරන්න.", R),
  P("call_notes:write", "collections", "Write call notes", "ඇමතුම් සටහන් ලියන්න", "Not checked today: after-call notes follow See calls.", "දැනට පරීක්ෂා නොකෙරේ: ඇමතුමෙන් පසු සටහන් «ඇමතුම් බලන්න» අනුගමනය කරයි.", NOT_CHECKED),

  // ── Phone app & devices ──────────────────────────────────────────────────────
  P("devices:manage", "phone", "Manage shop phones", "ගබඩා දුරකථන කළමනාකරණය", "Approve, suspend, revoke and set up the phones paired with the shop.", "ගබඩාවට සම්බන්ධ දුරකථන අනුමත කරන්න, අත්හිටුවන්න, අවලංගු කරන්න සහ සකසන්න.", R),
  P("phone_contacts:view", "phone", "Search phone contacts", "දුරකථන සම්බන්ධතා සෙවීම", "Search contacts synced from the shop phones when billing.", "බිල්පත් සාදන විට ගබඩා දුරකථනවලින් සමමුහුර්ත සම්බන්ධතා සොයන්න.", R),

  // ── Messages (WhatsApp) ──────────────────────────────────────────────────────
  P("whatsapp:send", "messages", "Send WhatsApp messages", "WhatsApp පණිවිඩ යවන්න", "Use the WhatsApp hub: receipts, reminders and follow-ups.", "WhatsApp මධ්‍යස්ථානය භාවිත කරන්න: රිසිට්පත්, සිහි කැඳවීම් සහ පසු විපරම්."),
  P("whatsapp:manage", "messages", "Manage WhatsApp", "WhatsApp කළමනාකරණය", "Edit WhatsApp message templates and settings.", "WhatsApp පණිවිඩ සැකිලි සහ සැකසුම් සංස්කරණය කරන්න."),

  // ── Activity & approvals ─────────────────────────────────────────────────────
  P("activity:view", "activity", "See the activity feed", "ක්‍රියාකාරකම් පෝෂකය බලන්න", "See what staff did across the shop and the daily summary.", "සේවකයන් ගබඩාව පුරා කළ දේ සහ දෛනික සාරාංශය බලන්න."),
  P("activity:check", "activity", "Mark activity checked", "ක්‍රියාකාරකම් පරීක්ෂා කළ බව", "Mark events as checked and see each staff member's summary.", "සිදුවීම් පරීක්ෂා කළ බව සලකුණු කරන්න සහ සේවකයෙකුගේ සාරාංශය බලන්න."),
  P("approvals:decide", "activity", "Decide approvals", "අනුමැතිය තීරණය කරන්න", "Approve or reject staff requests for discounts, voids and deletes.", "වට්ටම්, අවලංගු කිරීම් සහ මකා දැමීම් සඳහා සේවක ඉල්ලීම් අනුමත හෝ ප්‍රතික්ෂේප කරන්න.", R),

  // ── Reports & accounting ─────────────────────────────────────────────────────
  P("dashboard:view", "reports", "See the dashboard", "ප්‍රධාන පුවරුව බලන්න", "Open the dashboard and the overview report.", "ප්‍රධාන පුවරුව සහ සමාලෝචන වාර්තාව විවෘත කරන්න."),
  P("dashboard:manage_templates", "reports", "Set dashboard layouts", "ප්‍රධාන පුවරු සැකැස්ම සකසන්න", "Edit the default dashboard layout for each role.", "එක් එක් භූමිකාවට පෙරනිමි ප්‍රධාන පුවරු සැකැස්ම සංස්කරණය කරන්න."),
  P("accounting:view", "reports", "See accounting", "ගිණුම්කරණය බලන්න", "Open accounting, financial reports and the expense list.", "ගිණුම්කරණය, මූල්‍ය වාර්තා සහ වියදම් ලැයිස්තුව විවෘත කරන්න."),
  P("accounting:manage_expenses", "reports", "Manage expenses", "වියදම් කළමනාකරණය", "Add, edit and delete expenses.", "වියදම් එක් කරන්න, සංස්කරණය කරන්න සහ මකන්න.", R),
  P("accounting:export_pdf", "reports", "Export reports as PDF", "වාර්තා PDF ලෙස අපනයනය", "Download financial reports as PDF.", "මූල්‍ය වාර්තා PDF ලෙස බාගත කරන්න.", R),
  P("accounting:export_excel", "reports", "Export reports as Excel", "වාර්තා Excel ලෙස අපනයනය", "Download financial reports as Excel.", "මූල්‍ය වාර්තා Excel ලෙස බාගත කරන්න.", R),
  P("reports:export", "reports", "Export menu on reports", "වාර්තා අපනයන මෙනුව", "Show the export menu on report pages. Only the app checks this one.", "වාර්තා පිටුවල අපනයන මෙනුව පෙන්වන්න. මෙය පරීක්ෂා කරන්නේ යෙදුම පමණි.", R),

  // ── Cash locker ──────────────────────────────────────────────────────────────
  P("locker:count", "locker", "Count the locker", "ලාච්චුව ගණන් කරන්න", "Open and close the cash locker and record locker expenses.", "මුදල් ලාච්චුව විවෘත කර වසා දමන්න සහ ලාච්චු වියදම් සටහන් කරන්න."),
  P("locker:manage", "locker", "Manage the locker", "ලාච්චුව කළමනාකරණය", "See the locker history, accept differences and set the float.", "ලාච්චු ඉතිහාසය බලන්න, වෙනස්කම් පිළිගන්න සහ ආරම්භක මුදල සකසන්න.", R),

  // ── Staff, roles & permissions ───────────────────────────────────────────────
  P("user:view", "staff", "See staff", "සේවකයන් බලන්න", "Open the staff list.", "සේවක ලැයිස්තුව විවෘත කරන්න."),
  P("user:create", "staff", "Add staff", "සේවකයන් එක් කරන්න", "Create a staff account.", "සේවක ගිණුමක් සාදන්න."),
  P("user:update", "staff", "Edit staff", "සේවකයන් සංස්කරණය", "Change staff details and reset passwords.", "සේවක විස්තර වෙනස් කර මුරපද යළි සකසන්න."),
  P("user:delete", "staff", "Remove staff", "සේවකයන් ඉවත් කරන්න", "Deactivate or delete a staff account.", "සේවක ගිණුමක් අක්‍රිය කරන්න හෝ මකන්න.", R),
  P("user:assign_role", "staff", "Give staff a role", "සේවකයන්ට භූමිකා පවරන්න", "Change which roles a person has.", "පුද්ගලයෙකුට ඇති භූමිකා වෙනස් කරන්න.", R),
  P("user:bulk_create", "staff", "Add many staff", "සේවකයන් රැසක් එක් කරන්න", "Import staff accounts in bulk.", "සේවක ගිණුම් තොග වශයෙන් ආයාත කරන්න.", NOT_CHECKED),
  P("user:bulk_delete", "staff", "Remove many staff", "සේවකයන් රැසක් ඉවත් කරන්න", "Remove several staff accounts at once.", "සේවක ගිණුම් කිහිපයක් එකවර ඉවත් කරන්න.", { risk: true, enforced: false }),
  P("user:bulk_assign_role", "staff", "Give many staff a role", "සේවකයන් රැසකට භූමිකා පවරන්න", "Change roles for several people at once.", "පුද්ගලයන් කිහිප දෙනෙකුගේ භූමිකා එකවර වෙනස් කරන්න.", { risk: true, enforced: false }),
  P("role:view", "staff", "See roles", "භූමිකා බලන්න", "Open the roles list and who has each role.", "භූමිකා ලැයිස්තුව සහ එක් එක් භූමිකාව ඇති අය බලන්න."),
  P("role:create", "staff", "Add roles", "භූමිකා එක් කරන්න", "Create a role.", "භූමිකාවක් සාදන්න."),
  P("role:update", "staff", "Edit roles", "භූමිකා සංස්කරණය", "Rename a role or change its details.", "භූමිකාවක නම හෝ විස්තර වෙනස් කරන්න."),
  P("role:delete", "staff", "Remove roles", "භූමිකා ඉවත් කරන්න", "Deactivate a role.", "භූමිකාවක් අක්‍රිය කරන්න.", R),
  P("role:assign_permission", "staff", "Change what a role can do", "භූමිකාවකට හැකි දේ වෙනස් කරන්න", "Change a role's permissions and which people are in it.", "භූමිකාවක අවසර සහ එහි සිටින පුද්ගලයන් වෙනස් කරන්න.", R),
  P("role:bulk_create", "staff", "Add many roles", "භූමිකා රැසක් එක් කරන්න", "Create several roles at once.", "භූමිකා කිහිපයක් එකවර සාදන්න.", NOT_CHECKED),
  P("role:bulk_delete", "staff", "Remove many roles", "භූමිකා රැසක් ඉවත් කරන්න", "Remove several roles at once.", "භූමිකා කිහිපයක් එකවර ඉවත් කරන්න.", { risk: true, enforced: false }),
  P("role:bulk_assign_permission", "staff", "Change many roles", "භූමිකා රැසක් වෙනස් කරන්න", "Change permissions on several roles at once.", "භූමිකා කිහිපයක අවසර එකවර වෙනස් කරන්න.", { risk: true, enforced: false }),
  P("workforce:view", "staff", "See the workforce", "කාර්ය මණ්ඩලය බලන්න", "Open the technician and workload roster.", "කාර්මික සහ වැඩ බර ලැයිස්තුව විවෘත කරන්න."),
  P("workforce:manage", "staff", "Manage technicians", "කාර්මිකයන් කළමනාකරණය", "Add and edit technicians.", "කාර්මිකයන් එක් කර සංස්කරණය කරන්න."),

  // ── Settings & locations ─────────────────────────────────────────────────────
  P("config:view", "settings", "See settings", "සැකසුම් බලන්න", "Open the shop settings.", "ගබඩා සැකසුම් විවෘත කරන්න."),
  P("config:manage", "settings", "Change settings", "සැකසුම් වෙනස් කරන්න", "Change shop settings, bill details, retail receipts and activity reasons.", "ගබඩා සැකසුම්, බිල්පත් විස්තර, සිල්ලර රිසිට්පත් සහ ක්‍රියාකාරකම් හේතු වෙනස් කරන්න."),
  P("warehouse:view", "settings", "See locations", "ස්ථාන බලන්න", "Open the locations (warehouses) list.", "ස්ථාන (ගබඩා) ලැයිස්තුව විවෘත කරන්න."),
  P("warehouse:manage", "settings", "Manage locations", "ස්ථාන කළමනාකරණය", "Add, edit and delete locations.", "ස්ථාන එක් කරන්න, සංස්කරණය කරන්න සහ මකන්න."),

  // ── Data import & export ─────────────────────────────────────────────────────
  P("data_arena:view", "data", "Open Data Arena", "දත්ත ක්‍රීඩාංගනය විවෘත කරන්න", "Open the import and export page.", "ආයාත සහ අපනයන පිටුව විවෘත කරන්න."),
  P("data_arena:export", "data", "Export data", "දත්ත අපනයනය", "Export customers, equipment and bills to a file.", "පාරිභෝගිකයන්, උපකරණ සහ බිල්පත් ගොනුවකට අපනයනය කරන්න.", R),
  P("data_arena:import", "data", "Import data", "දත්ත ආයාතය", "Not checked today: imports follow the bulk-import permissions below.", "දැනට පරීක්ෂා නොකෙරේ: ආයාත පහත තොග-ආයාත අවසර අනුගමනය කරයි.", { risk: true, enforced: false }),
  P("customer:action:bulk_import", "data", "Import customers", "පාරිභෝගිකයන් ආයාත", "Bring in customers from a spreadsheet.", "පාරිභෝගිකයන් පැතුරුම්පතකින් ගෙන එන්න.", R),
  P("equipment:action:bulk_import", "data", "Import equipment", "උපකරණ ආයාත", "Bring in equipment from a spreadsheet.", "උපකරණ පැතුරුම්පතකින් ගෙන එන්න.", R),

  // ── Legacy ───────────────────────────────────────────────────────────────────
  P(
    "inventory_permission",
    "legacy",
    "Broad legacy access",
    "පුළුල් පැරණි ප්‍රවේශය",
    "Opens: Customers, Equipment, Rental history, Accounting, Reports and Maintenance pages, the collections and receivables reports, equipment performance, invoice ageing, the Data Arena import and export, money-owed dashboard widgets and discounts in settlement.",
    "විවෘත කරන්නේ: පාරිභෝගිකයන්, උපකරණ, කුලී ඉතිහාසය, ගිණුම්කරණය, වාර්තා සහ නඩත්තු පිටු, අය කිරීම් සහ ලැබිය යුතු වාර්තා, උපකරණ කාර්යසාධනය, බිල්පත් වයස් විශ්ලේෂණය, දත්ත ආයාත සහ අපනයන, ලැබිය යුතු මුදල් පුවරු කොටස් සහ බේරුම් කිරීමේ වට්ටම්.",
    R,
  ),
];

// Starting points for a role. Nothing here is saved by itself: the app fills the draft with these.
export const PERMISSION_PRESETS = [
  {
    key: "cashier",
    en: "Cashier",
    si: "මුදල් අයකැමි",
    codes: [
      "invoice:view", "invoice:create", "invoice:action:add_payment", "invoice:action:process_return",
      "invoice:field:edit_discount", "invoice:field:edit_transport_fee",
      "invoice:signature:view", "invoice:signature:request", "user:signature:manage_own",
      "customer:view", "customer:create", "equipment:view", "category:view",
      "retail:view", "retail:sell", "phone_contacts:view", "calls:view", "whatsapp:send", "locker:count",
    ],
  },
  {
    key: "manager",
    en: "Manager",
    si: "කළමනාකරු",
    // everything except the codes below
    allExcept: [
      "role:view", "role:create", "role:update", "role:delete", "role:assign_permission", "role:bulk_create",
      "role:bulk_delete", "role:bulk_assign_permission", "user:delete", "user:bulk_create", "user:bulk_delete",
      "user:bulk_assign_role", "config:manage", "whatsapp:manage", "devices:manage", "invoice:delete:any",
      "retail:backdate", "data_arena:import", "customer:tier_override",
    ],
  },
  {
    key: "storekeeper",
    en: "Storekeeper",
    si: "ගබඩාකරු",
    codes: [
      "equipment:view", "equipment:create", "equipment:edit", "equipment:bulk_edit", "equipment:action:bulk_import",
      "category:view", "category:create", "category:edit", "defect:view", "defect:create", "warehouse:view",
      "retail:view", "retail:product_manage", "retail:stock_receive", "retail:stock_adjust",
      "invoice:view", "customer:view",
    ],
  },
  {
    key: "technician",
    en: "Technician",
    si: "කාර්මිකයා",
    codes: ["defect:view", "defect:create", "defect:resolve", "equipment:view", "workforce:view"],
  },
  {
    key: "accountant",
    en: "Accountant",
    si: "ගණකාධිකාරී",
    codes: [
      "accounting:view", "accounting:manage_expenses", "accounting:export_pdf", "accounting:export_excel", "reports:export",
      "dashboard:view", "invoice:view", "invoice:print_log:view", "customer:view", "retail:view", "retail:reports",
      "retail:cost_view", "locker:count", "locker:manage", "data_arena:view", "data_arena:export", "inventory_permission",
    ],
  },
  {
    key: "view_only",
    en: "View only",
    si: "බැලීම පමණි",
    codes: [
      "dashboard:view", "invoice:view", "customer:view", "equipment:view", "category:view", "defect:view",
      "retail:view", "warehouse:view", "workforce:view", "config:view", "activity:view", "accounting:view",
    ],
  },
];

const BY_CODE = new Map(PERMISSION_CATALOG.map((p, i) => [p.code, { ...p, order: i }]));
const GROUP_ORDER = new Map(PERMISSION_GROUPS.map((g, i) => [g.key, i]));

export const getCatalogEntry = (code) => BY_CODE.get(code) || null;
export const catalogCodes = () => PERMISSION_CATALOG.map((p) => p.code);

/** Preset as a plain list of codes (resolves "everything except"). Unknown codes are dropped. */
export const presetCodes = (preset) =>
  preset.allExcept
    ? PERMISSION_CATALOG.map((p) => p.code).filter((c) => c !== "inventory_permission" && !preset.allExcept.includes(c))
    : preset.codes;

/** Rows for the PERMISSIONs table: what new shops are provisioned with and what the migration upserts. */
export const permissionRows = () => {
  const groupLabel = new Map(PERMISSION_GROUPS.map((g) => [g.key, g.en]));
  return PERMISSION_CATALOG.map((p) => ({
    permission_code: p.code,
    module_name: groupLabel.get(p.group),
    description: p.den,
  }));
};

/**
 * Describe a permission row from the database for the matrix. Codes the catalogue does not know are
 * kept (group "other", their own text) so nothing a shop holds is ever hidden.
 */
export const describePermission = (row) => {
  const entry = BY_CODE.get(row.permission_code);
  if (!entry) {
    return {
      group: OTHER_GROUP.key,
      label_en: row.permission_code,
      label_si: row.permission_code,
      description_en: row.description || "",
      description_si: row.description || "",
      risk: false,
      enforced: true,
      order: 10000 + (Number(row.permission_id) || 0),
    };
  }
  return {
    group: entry.group,
    label_en: entry.en,
    label_si: entry.si,
    description_en: entry.den,
    description_si: entry.dsi,
    risk: entry.risk,
    enforced: entry.enforced,
    order: entry.order,
  };
};

export const groupsInUse = (keys) =>
  [...PERMISSION_GROUPS, OTHER_GROUP]
    .filter((g) => keys.has(g.key))
    .sort((a, b) => (GROUP_ORDER.get(a.key) ?? 999) - (GROUP_ORDER.get(b.key) ?? 999))
    .map((g) => ({ key: g.key, label_en: g.en, label_si: g.si }));
