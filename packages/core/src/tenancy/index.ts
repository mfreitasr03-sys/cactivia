// Módulo `tenancy` — API pública.
export {
  can,
  canAssignRole,
  canManageMember,
  TENANCY_ACTIONS,
  type TenancyAction,
} from './permissions';
export { TenancyError, type TenancyErrorCode } from './errors';
export type { AuthenticatedUser } from './identity';
export { createOrganization, type OrganizationCreationPolicy } from './organizations';
export {
  acceptInvitation,
  createInvitation,
  hashInvitationToken,
  INVITATION_TTL_MS,
} from './invitations';
export { changeMemberRole, listMembers, removeMember, type MemberSummary } from './members';
