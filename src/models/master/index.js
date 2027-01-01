import SuperAdminFactory from "./SuperAdmin.js";
import TenantFactory from "./Tenant.js";
import GlobalUserFactory from "./GlobalUser.js";
import AuditLogFactory from "./AuditLog.js";
import TenantSubscriptionFactory from "./TenantSubscription.js";
import PlatformConfigFactory from "./PlatformConfig.js";
import ContactInquiryFactory from "./ContactInquiry.js";
import TranslationPackFactory from "./TranslationPack.js";
import DevicePairingCodeFactory from "./DevicePairingCode.js";
import DeviceRegistryFactory from "./DeviceRegistry.js";
import PasswordResetCodeFactory from "./PasswordResetCode.js";
import AskShopFactory from "./AskShop.js";
import AskQuestionFactory from "./AskQuestion.js";
import AskCreditEntryFactory from "./AskCreditEntry.js";

let masterModels = null;

export const initMasterModels = (masterSequelize) => {
  if (masterModels) return masterModels;

  const SuperAdmin = SuperAdminFactory(masterSequelize);
  const Tenant = TenantFactory(masterSequelize);
  const GlobalUser = GlobalUserFactory(masterSequelize);
  const AuditLog = AuditLogFactory(masterSequelize);
  const TenantSubscription = TenantSubscriptionFactory(masterSequelize);
  const PlatformConfig = PlatformConfigFactory(masterSequelize);
  const ContactInquiry = ContactInquiryFactory(masterSequelize);
  const TranslationPack = TranslationPackFactory(masterSequelize);
  const DevicePairingCode = DevicePairingCodeFactory(masterSequelize);
  const DeviceRegistry = DeviceRegistryFactory(masterSequelize);
  const PasswordResetCode = PasswordResetCodeFactory(masterSequelize);
  const AskShop = AskShopFactory(masterSequelize);
  const AskQuestion = AskQuestionFactory(masterSequelize);
  const AskCreditEntry = AskCreditEntryFactory(masterSequelize);

  // Associations
  Tenant.hasMany(GlobalUser, { foreignKey: "target_tenant_id" });
  GlobalUser.belongsTo(Tenant, { foreignKey: "target_tenant_id" });

  AuditLog.belongsTo(SuperAdmin, { foreignKey: "super_admin_id" });
  SuperAdmin.hasMany(AuditLog, { foreignKey: "super_admin_id" });

  Tenant.hasMany(TenantSubscription, { foreignKey: "tenant_id" });
  TenantSubscription.belongsTo(Tenant, { foreignKey: "tenant_id" });

  masterModels = {
    SuperAdmin,
    Tenant,
    GlobalUser,
    AuditLog,
    TenantSubscription,
    PlatformConfig,
    ContactInquiry,
    TranslationPack,
    DevicePairingCode,
    DeviceRegistry,
    PasswordResetCode,
    AskShop,
    AskQuestion,
    AskCreditEntry,
    sequelize: masterSequelize,
  };

  return masterModels;
};

export const getMasterModels = () => {
  if (!masterModels) {
    throw new Error(
      "Master models not initialized. Call initMasterModels() first.",
    );
  }
  return masterModels;
};
