// Módulo `records` — consulta de registros canônicos (contatos da Etapa 2.6c).
export { RecordsError, type RecordsErrorCode } from './errors';
export {
  exportContactData,
  getContactDetail,
  listContacts,
  type ContactChannelValue,
  type ContactDetail,
  type ContactListItem,
  type ContactListPage,
  type PermissionTail,
} from './contacts';
