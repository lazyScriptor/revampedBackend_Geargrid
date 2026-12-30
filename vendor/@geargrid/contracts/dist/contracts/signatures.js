import { z } from "zod";
import { successEnvelope } from "../envelope.js";
import { PositiveInt, NonNegativeInt, Money, ISODate, SignatureCheckpoint, SignatureRole, SignatureSource, SignatureStatus, } from "../primitives.js";
// ─────────────────────────────────────────────────────────────────────────
// Signature capture subsystem
//
// Flow:
//   1. Operator (authenticated) calls CreateSignatureRequest -> gets { token, url }
//   2. POS shows a QR of the url (served by frontend at /sign/<token>)
//   3. Any phone scans -> hits GetSignatureSession (public, token-authed)
//   4. Phone submits one signature per required role via SubmitSignature (public)
//   5. Backend emits "signature:captured" + "signature:all-captured" via socket
//   6. Operator may cancel in-flight sessions via CancelSignatureRequest
//
// Operator convenience:
//   - SetOperatorSignature stores a reusable PNG against USERS so the operator
//     doesn't redraw on every bill. Public sign page can tap "Use my saved
//     signature" to apply it in one tap, no drawing required.
// ─────────────────────────────────────────────────────────────────────────
const InvoiceSummary = z.object({
    invoice_id: PositiveInt,
    invoice_number: z.string(),
    total_amount: Money,
    amount_paid: Money,
    deposit_held: Money,
    customer_name: z.string().nullable(),
});
const TenantBranding = z.object({
    business_display_name: z.string(),
    logo_url: z.string().nullable(),
    primary_color: z.string(),
    secondary_color: z.string(),
});
const RentalTerms = z.object({
    markdown: z.string(),
    version: z.number().int(),
});
const OperatorSavedSignature = z
    .object({
    operator_user_id: PositiveInt,
    operator_name: z.string(),
    has_saved_signature: z.boolean(),
})
    .nullable();
const CapturedSignatureSummary = z.object({
    role: SignatureRole,
    signatory_name: z.string(),
    captured_at: ISODate,
});
// ── CreateSignatureRequest ──────────────────────────────────────────────
// Operator triggers a signature capture session. Returns a token the POS
// turns into a QR for the phone(s) to scan.
export const CreateSignatureRequestContract = {
    path: "/invoices/:id/signature-requests",
    method: "POST",
    params: z.object({ id: PositiveInt }),
    body: z.object({
        checkpoint: SignatureCheckpoint,
        required_roles: z.array(SignatureRole).min(1).max(4),
        expires_in_minutes: z.number().int().min(1).max(60).default(10),
    }),
    response: successEnvelope(z.object({
        token: z.string(),
        sign_path: z.string(), // e.g. "/sign/abc123" — frontend prepends its origin
        checkpoint: SignatureCheckpoint,
        required_roles: z.array(SignatureRole),
        expires_at: ISODate,
        // Optional so an app that is newer than the server still works.
        // The counter listens for this request's "signed" message by its id.
        request_id: PositiveInt.optional(),
        status: SignatureStatus.optional(),
        // Signed already when the request is made (the shop's saved signature).
        auto_signed_roles: z.array(SignatureRole).optional(),
        pending_roles: z.array(SignatureRole).optional(),
    })),
};
// ── GetSignatureSession (PUBLIC, token-authed) ──────────────────────────
// The phone fetches this to render the sign page: invoice summary, tenant
// branding, terms, which roles still need to sign, and whether the operator's
// stored signature is available for one-tap application.
export const GetSignatureSessionContract = {
    path: "/signatures/public/:token",
    method: "GET",
    params: z.object({ token: z.string().min(10) }),
    response: successEnvelope(z.object({
        status: SignatureStatus,
        checkpoint: SignatureCheckpoint,
        invoice: InvoiceSummary,
        tenant: TenantBranding,
        terms: RentalTerms,
        required_roles: z.array(SignatureRole),
        captured_roles: z.array(CapturedSignatureSummary),
        pending_roles: z.array(SignatureRole),
        operator_saved_signature: OperatorSavedSignature,
        expires_at: ISODate,
    })),
};
// ── SubmitSignature (PUBLIC) ────────────────────────────────────────────
// One submission per role. Either provide image_data_url (drawn PNG) OR set
// use_stored_operator_signature=true (only valid for OPERATOR role AND only
// when the session's requesting-operator has a stored signature).
export const SubmitSignatureContract = {
    path: "/signatures/public/:token",
    method: "POST",
    params: z.object({ token: z.string().min(10) }),
    body: z
        .object({
        role: SignatureRole,
        signatory_name: z.string().min(1).max(150),
        agreed_to_terms: z.literal(true),
        terms_version: z.number().int(),
        use_stored_operator_signature: z.boolean().default(false),
        image_data_url: z.string().optional(),
    })
        .refine((v) => v.use_stored_operator_signature || !!v.image_data_url, "Either image_data_url or use_stored_operator_signature=true is required"),
    response: successEnvelope(z.object({
        signature_id: PositiveInt,
        role: SignatureRole,
        status: SignatureStatus,
        captured_roles: z.array(SignatureRole),
        pending_roles: z.array(SignatureRole),
        all_captured: z.boolean(),
    })),
};
// ── CancelSignatureRequest (auth) ───────────────────────────────────────
export const CancelSignatureRequestContract = {
    path: "/signatures/requests/:token",
    method: "DELETE",
    params: z.object({ token: z.string().min(10) }),
    response: successEnvelope(z.object({ cancelled: z.boolean() })),
};
// ── ListInvoiceSignatures (auth) ────────────────────────────────────────
// Captured signatures for an invoice, grouped by checkpoint. Used by the
// receipt renderer and the audit view.
export const ListInvoiceSignaturesContract = {
    path: "/invoices/:id/signatures",
    method: "GET",
    params: z.object({ id: PositiveInt }),
    response: successEnvelope(z.object({
        signatures: z.array(z.object({
            signature_id: PositiveInt,
            checkpoint: SignatureCheckpoint,
            role: SignatureRole,
            signatory_name: z.string(),
            signatory_user_id: PositiveInt.nullable(),
            image_url: z.string(),
            source: SignatureSource,
            captured_at: ISODate,
            terms_version_signed: z.number().int().nullable(),
        })),
    })),
};
// ── SetOperatorSignature (auth) ─────────────────────────────────────────
// Store or replace the authenticated operator's reusable signature.
export const SetOperatorSignatureContract = {
    path: "/me/signature",
    method: "POST",
    body: z.object({
        image_data_url: z.string().min(30), // base64 PNG; sanity minimum
    }),
    response: successEnvelope(z.object({
        signature_url: z.string(),
        captured_at: ISODate,
    })),
};
// ── DeleteOperatorSignature (auth) ──────────────────────────────────────
export const DeleteOperatorSignatureContract = {
    path: "/me/signature",
    method: "DELETE",
    response: successEnvelope(z.object({ deleted: z.boolean() })),
};
// ── GetRentalTerms (auth) + UpdateRentalTerms (admin) ───────────────────
export const GetRentalTermsContract = {
    path: "/config/rental-terms",
    method: "GET",
    response: successEnvelope(z.object({
        markdown: z.string(),
        version: z.number().int(),
        updated_at: ISODate.nullable(),
    })),
};
export const UpdateRentalTermsContract = {
    path: "/config/rental-terms",
    method: "PUT",
    body: z.object({
        markdown: z.string().min(1).max(50_000),
    }),
    response: successEnvelope(z.object({
        markdown: z.string(),
        version: z.number().int(),
        updated_at: ISODate,
    })),
};
// ─────────────────────────────────────────────────────────────────────────
// Paired-PWA device flow
//
// A phone installs the frontend as a PWA, generates its own device_id
// (crypto.randomUUID stored in localStorage), and pairs itself to an
// operator via a one-time 6-char code the operator GENERATES on their POS.
// Once paired, the phone is a known operator surface:
//   • Backend knows the operator's user_id and tenant from the device_id
//   • Phone can poll for pending signature requests on that operator
//   • Phone's simplified sign page needs no login, no name, no agree box
//
// Pairing codes live cross-tenant in geargrid_master.DEVICE_PAIRING_CODES
// so the phone can claim one without knowing the tenant yet. OPERATOR_DEVICES
// stays per-tenant.
// ─────────────────────────────────────────────────────────────────────────
const TenantBrandingLite = z.object({
    business_display_name: z.string(),
    logo_url: z.string().nullable(),
    primary_color: z.string(),
    secondary_color: z.string(),
});
const PairedOperatorInfo = z.object({
    user_id: PositiveInt,
    operator_name: z.string(),
    has_saved_signature: z.boolean(),
    username: z.string().nullable().optional(),
});
export const DeviceStatusEnum = z.enum(["PENDING", "ACTIVE", "SUSPENDED", "REVOKED"]);
export const DeviceCapabilityKeyEnum = z.enum([
    "signatures",
    "photos",
    "caller_brief",
    "bill_view",
    "push",
    "contact_sync",
    "call_logging",
    "click_to_call",
]);
export const DeviceCapabilityMapSchema = z.object({
    signatures: z.boolean().optional(),
    photos: z.boolean().optional(),
    caller_brief: z.boolean().optional(),
    bill_view: z.boolean().optional(),
    push: z.boolean().optional(),
    contact_sync: z.boolean().optional(),
    call_logging: z.boolean().optional(),
    click_to_call: z.boolean().optional(),
});
// POST /api/me/devices/pairing-code  (auth; operator on POS generates code)
export const MintPairingCodeContract = {
    path: "/me/devices/pairing-code",
    method: "POST",
    body: z
        .object({
        requested_capabilities: DeviceCapabilityMapSchema.optional(),
    })
        .optional(),
    response: successEnvelope(z.object({
        code: z.string(),
        expires_at: ISODate,
        requested_capabilities: DeviceCapabilityMapSchema.nullable().optional(),
    })),
};
// GET /api/public/devices/pair/:code  (public; phone previews requested capabilities & approval status)
export const GetPairingCodePreviewContract = {
    path: "/public/devices/pair/:code",
    method: "GET",
    params: z.object({ code: z.string().trim().min(4).max(16) }),
    response: successEnvelope(z.object({
        code: z.string(),
        shop_name: z.string().nullable().optional(),
        staff_name: z.string().nullable().optional(),
        expires_at: ISODate,
        requested_capabilities: z.record(z.string(), z.boolean()),
        approval_mode: z
            .enum(["admin_approves_all", "auto_approve_admin_phones", "auto_approve_all"])
            .optional(),
        will_require_approval: z.boolean().optional(),
    })),
};
// POST /api/public/devices/pair  (public; phone claims the code)
export const ClaimPairingCodeContract = {
    path: "/public/devices/pair",
    method: "POST",
    body: z.object({
        code: z.string().min(4).max(16),
        device_id: z.string().min(8).max(64),
        device_label: z.string().max(100).optional(),
        device_model: z.string().trim().max(100).nullable().optional(),
        os_version: z.string().trim().max(20).nullable().optional(),
        app_version: z.string().trim().max(32).nullable().optional(),
        consented_capabilities: DeviceCapabilityMapSchema.optional(),
    }),
    response: successEnvelope(z.object({
        operator_device_id: PositiveInt,
        device_id: z.string(),
        tenant_db_name: z.string().optional(),
        device_token: z.string().optional(),
        status: DeviceStatusEnum.optional(),
        effective_capabilities: z.record(z.string(), z.boolean()).optional(),
        operator: PairedOperatorInfo,
        tenant: TenantBrandingLite,
        paired_at: ISODate,
    })),
};
// GET /api/public/devices/:device_id/status  (public, phone polls on launch)
export const GetDeviceStatusContract = {
    path: "/public/devices/:device_id/status",
    method: "GET",
    params: z.object({ device_id: z.string().min(8).max(64) }),
    response: successEnvelope(z.object({
        paired: z.boolean(),
        shop_inactive: z.boolean().optional(),
        device_status: DeviceStatusEnum.optional(),
        operator: PairedOperatorInfo.nullable(),
        tenant: TenantBrandingLite.nullable(),
    })),
};
// GET /api/me/devices  (auth; operator lists their paired phones)
export const ListMyDevicesContract = {
    path: "/me/devices",
    method: "GET",
    response: successEnvelope(z.object({
        devices: z.array(z.object({
            operator_device_id: PositiveInt,
            device_id: z.string(),
            device_label: z.string().nullable(),
            user_agent: z.string().nullable(),
            paired_at: ISODate,
            last_seen_at: ISODate.nullable(),
            status: DeviceStatusEnum.optional(),
            device_model: z.string().nullable().optional(),
            os_version: z.string().nullable().optional(),
            effective_capabilities: z.record(z.string(), z.boolean()).optional(),
            is_native_app: z.boolean().optional(),
            app_version: z.string().nullable().optional(),
            contact_sync_enabled: z.boolean().optional(),
            contact_count: NonNegativeInt.optional(),
            contacts_synced_at: ISODate.nullable().optional(),
            briefs_synced_at: ISODate.nullable().optional(),
        })),
    })),
};
// DELETE /api/me/devices/:operator_device_id  (auth; operator unpairs)
export const UnpairDeviceContract = {
    path: "/me/devices/:operator_device_id",
    method: "DELETE",
    params: z.object({ operator_device_id: PositiveInt }),
    response: successEnvelope(z.object({ unpaired: z.boolean() })),
};
// GET /api/public/devices/:device_id/pending-signatures  (public, phone polls)
// Returns pending signature requests addressed to the device's paired
// operator — the PWA uses this on launch to auto-navigate to the sign page.
export const GetDevicePendingSignaturesContract = {
    path: "/public/devices/:device_id/pending-signatures",
    method: "GET",
    params: z.object({ device_id: z.string().min(8).max(64) }),
    response: successEnvelope(z.object({
        pending: z.array(z.object({
            token: z.string(),
            invoice_id: PositiveInt,
            invoice_number: z.string(),
            checkpoint: SignatureCheckpoint,
            required_roles: z.array(SignatureRole),
            pending_roles: z.array(SignatureRole),
            expires_at: ISODate,
        })),
    })),
};
//# sourceMappingURL=signatures.js.map