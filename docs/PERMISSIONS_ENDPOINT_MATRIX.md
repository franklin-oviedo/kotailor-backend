# Matriz de permisos por endpoint Hono

Fecha de corte: 2026-12-26

Esta matriz describe el backend de producción Hono. Nest conserva
implementaciones locales y de compatibilidad, pero no es el backend de
producción.

Convenciones:

- **Público:** no requiere sesión.
- **Sesión:** requiere una sesión válida.
- **Miembro:** requiere membresía activa en el taller indicado.
- **Encargado:** propietario o encargado.
- **Propietario:** únicamente propietario.
- **Empleado:** miembro con rol `staff`.
- **Cliente:** cuenta vinculada activa al taller indicado.
- **Soporte:** plataforma autorizada, independiente de membresías.

Cada ruta de taller usa el `workshopId` de la ruta y verifica la membresía o
el vínculo antes de consultar el recurso. Las rutas internas no aceptan un
tenant desde el cuerpo para sustituir el tenant de la URL.

## Autenticación y sesiones

| Método y ruta | Rol autorizado | Alcance |
|---|---|---|
| `GET /api/auth/google` | Público | Inicia OAuth administrativo |
| `GET /api/auth/google/client` | Público | Inicia OAuth del portal |
| `GET /api/auth/google/callback` | Estado OAuth firmado | Completa OAuth administrativo |
| `GET /api/auth/google/client/callback` | Estado OAuth firmado | Completa OAuth del portal |
| `GET /api/auth/me` | Sesión válida | Sesión y talleres visibles |
| `POST /api/auth/logout` | Sesión válida | Cierra sesión actual |

## Administración de talleres e invitaciones

| Método y ruta | Rol autorizado | Alcance |
|---|---|---|
| `POST /api/admin/invitations` | Soporte | Crea invitación de taller o usuario |
| `GET /api/admin/invitations` | Soporte | Historial de invitaciones de plataforma |
| `POST /api/admin/invitations/:invitationId/resend` | Soporte | Reenvía únicamente si conserva autoridad |
| `POST /api/workshops/:workshopId/administrator-invitations` | Propietario | Invita miembro administrativo |
| `POST /api/workshops/:workshopId/staff-invitations` | Propietario | Invita empleado; sujeto a cupo |
| `GET /api/workshops/:workshopId/employees` | Propietario o encargado | Lista empleados del taller |
| `GET /api/workshops/:workshopId/audit-events` | Propietario o encargado | Auditoría del taller |
| `GET /api/workshops/:workshopId/invitations` | Propietario o encargado | Historial de invitaciones del taller |
| `POST /api/workshops/:workshopId/employees/:employeeId/remove` | Propietario | Retira miembro operativo |
| `POST /api/workshops/:workshopId/customer-invitations` | Propietario o encargado | Invita ficha específica |
| `GET /api/workshops/:workshopId/customers/:customerId/customer-invitations` | Propietario o encargado | Estado de invitaciones del cliente |
| `GET /api/workshops/:workshopId/customers/:customerId/portal-access` | Propietario o encargado | Estado del acceso del cliente |
| `POST /api/workshops/:workshopId/customers/:customerId/portal-access/:action` | Propietario | Suspende/reactiva acceso |
| `POST /api/workshops/:workshopId/customers/:customerId/customer-invitations/revoke` | Propietario o encargado | Revoca invitaciones pendientes |
| `POST /api/invitations/stage` | Invitación válida y sesión | Vincula token a sesión |
| `GET /api/invitations/pending` | Cuenta receptora autenticada | Invitación pendiente del usuario |
| `POST /api/invitations/accept` | Cuenta receptora autenticada | Acepta una sola vez |
| `GET /api/workshops/creation-permission` | Sesión elegible | Permiso de creación |
| `POST /api/workshops` | Usuario autorizado por grant | Crea taller |

## Clientes, medidas y catálogo

| Método y ruta | Rol autorizado | Alcance |
|---|---|---|
| `GET,POST /api/workshops/:workshopId/catalog` | Miembro | Catálogo del taller |
| `PATCH /api/workshops/:workshopId/catalog/:itemId` | Miembro; escritura revisada | Revisión concurrente |
| `GET,POST /api/workshops/:workshopId/customers` | Miembro | Fichas del taller |
| `GET,PUT /api/workshops/:workshopId/customers/:customerId` | Miembro; `PUT` encargado | Ficha y edición |
| `GET,POST /api/workshops/:workshopId/customers/:customerId/email-change` | Miembro de consulta; encargado para solicitud | Cambio seguro de correo |
| `GET,POST /api/workshops/:workshopId/customers/:customerId/measurements` | Miembro | Medidas y versiones |
| `GET /api/workshops/:workshopId/customers/:customerId/measurement-submissions` | Miembro | Envíos pendientes |
| `POST /api/workshops/:workshopId/customers/:customerId/measurement-submissions/:submissionId/verify` | Miembro | Verifica una versión |

## Órdenes, producción y reportes

| Método y ruta | Rol autorizado | Alcance |
|---|---|---|
| `GET,PUT /api/workshops/:workshopId/order-settings` | Propietario para `PUT` | Configuración fiscal |
| `GET /api/workshops/:workshopId/orders` | Miembro | Órdenes del taller |
| `POST /api/workshops/:workshopId/orders` | Miembro | Crea orden con idempotencia |
| `GET /api/workshops/:workshopId/order-dashboard` | Miembro | Resumen operativo |
| `GET /api/workshops/:workshopId/production` | Miembro | Producción |
| `GET /api/workshops/:workshopId/orders/:orderId` | Miembro | Detalle de la orden |
| `PUT /api/workshops/:workshopId/orders/:orderId/status` | Propietario o encargado | Transición válida |
| `GET /api/workshops/:workshopId/reports/executive` | Propietario o encargado | Reporte ejecutivo |

## Finanzas, gastos e inventario

| Método y ruta | Rol autorizado | Alcance |
|---|---|---|
| Perfil, facturas, pagos, ITBIS, gastos e inventario bajo `/api/workshops/:workshopId` | Propietario o encargado en operaciones administrativas | Datos financieros del taller |
| `GET /api/workshops/:workshopId/billing-profile` | Propietario o encargado | Perfil fiscal |
| `PUT /api/workshops/:workshopId/billing-profile` | Propietario | Datos fiscales |
| `PUT /api/workshops/:workshopId/invoice-tax-settings` | Propietario | Configuración fiscal |
| `POST /api/workshops/:workshopId/orders/apply-pending-itbis` | Propietario | Aplica ITBIS pendiente |
| Crear, emitir, editar o anular facturas | Propietario o encargado según operación | Facturas del taller |
| PDF/ticket de factura o pago | Propietario o encargado | Documento generado |
| Categorías, gastos, materiales, recepciones y ajustes | Propietario o encargado | Inventario y gastos |
| Costos de producción y reversos | Propietario o encargado | Órdenes del taller |
| Pagos manuales y conciliación de recibos | Propietario o encargado | No permite sobrepago |
| Dashboard y cobranzas | Propietario o encargado | Reporte financiero |

## Citas y Google Calendar

| Método y ruta | Rol autorizado | Alcance |
|---|---|---|
| `GET,POST /api/workshops/:workshopId/appointments` | Miembro | Citas del taller |
| `PUT,POST cancel /api/workshops/:workshopId/appointments/:id` | Miembro | Modifica/cancela cita propia |
| `POST /api/workshops/:workshopId/calendar/authorization` | Propietario o encargado | Autoriza Google |
| `GET /api/workshops/:workshopId/calendar` | Propietario o encargado | Estado de conexión |
| `GET /api/workshops/:workshopId/calendar/calendars` | Propietario o encargado | Calendarios disponibles |
| `GET,POST /api/workshops/:workshopId/calendar/selection` | Propietario o encargado | Selecciona calendario |
| `GET /api/workshops/:workshopId/calendar/move` | Propietario o encargado | Estado de migración |
| `POST /api/workshops/:workshopId/calendar/disconnect` | Propietario o encargado | Desconecta integración |
| `GET /api/calendar/google/callback` | Estado OAuth firmado | Recibe callback |
| `GET /api/client/workshops/:workshopId/appointments/options` | Cliente vinculado activo | Opciones propias |

## Portal de cliente

| Método y ruta | Rol autorizado | Alcance |
|---|---|---|
| `GET /api/client/workshops` | Cliente vinculado activo | Talleres propios |
| `GET /api/client/workshops/:workshopId/contact` | Cliente vinculado activo | Contacto de esa sastrería |
| `GET /api/client/workshops/:workshopId/catalog` | Cliente vinculado activo | Catálogo publicado |
| `GET,PUT /api/client/workshops/:workshopId/measurements` | Cliente vinculado activo | Medidas propias |
| `GET /api/client/workshops/:workshopId/measurement-drafts/:garment` | Cliente vinculado activo | Borrador propio |
| `PUT /api/client/workshops/:workshopId/measurement-drafts/:garment` | Cliente vinculado activo | Guarda borrador propio |
| `POST /api/client/workshops/:workshopId/measurement-drafts/:garment/submit` | Cliente vinculado activo | Envía borrador propio |
| `GET /api/client/workshops/:workshopId/measurement-submissions/:submissionId` | Cliente vinculado activo | Solicitud propia |

## Privacidad

| Método y ruta | Rol autorizado | Alcance |
|---|---|---|
| `GET,POST /api/client/workshops/:workshopId/deletion-requests` | Cliente vinculado activo | Solicitudes propias |
| `GET,POST /api/workshops/:workshopId/customers/:customerId/deletion-requests` | Propietario o encargado | Solicitudes de la ficha |
| `GET /api/workshops/:workshopId/deletion-requests` | Propietario o encargado | Cola del taller |
| `GET /api/workshops/:workshopId/deletion-requests/:requestId/references` | Propietario o encargado | Referencias seleccionadas |
| `POST /api/workshops/:workshopId/deletion-requests/:requestId/review` | Propietario o encargado | Inicia o reanuda revisión |
| `POST /api/workshops/:workshopId/deletion-requests/:requestId/identity-attestation` | Propietario o encargado | Atestación manual |
| `POST /api/workshops/:workshopId/deletion-requests/:requestId/decisions` | Propietario o encargado | Bloqueo/rechazo; no elimina |
| `POST /api/workshops/:workshopId/deletion-requests/:requestId/approvals` | Propietario o encargado | Aprobación registrada |
| `POST /api/workshops/:workshopId/deletion-requests/:requestId/conservation` | Propietario o encargado | Conservación registrada |
| `POST /api/workshops/:workshopId/deletion-requests/:requestId/anonymization` | Propietario o encargado | Prepara plan; no anonimiza datos |
| `POST /api/workshops/:workshopId/deletion-requests/:requestId/suppression-attempt` | Propietario o encargado | Intento sujeto al gate que bloquea la supresión real |
| `GET,POST /api/workshops/:workshopId/customers/:customerId/privacy-holds` | Propietario o encargado | Bloqueos de la ficha |
| `POST /api/workshops/:workshopId/customers/:customerId/privacy-holds/:holdId/release` | Propietario o encargado | Libera bloqueo |

## Rutas públicas y operativas

| Método y ruta | Rol autorizado | Alcance |
|---|---|---|
| `GET /` | Público | Estado básico |
| `GET /health` | Público | Estado de aplicación/base |
| `POST /api/public/requests` | Público con protección por límite | Solicitud pública |
| `GET /api/subscription-plans` | Público sin datos internos | Catálogo comercial |

## Controles transversales obligatorios

1. Toda ruta de taller valida sesión, origen para escrituras y UUID de tenant.
2. Toda consulta de recursos internos exige relación con `workshopId`.
3. Propietario, encargado y empleado conservan las restricciones existentes.
4. Los clientes no reciben membresía administrativa ni acceden a rutas internas.
5. Las operaciones que cambian permisos o datos sensibles requieren rol
   explícito además de sesión y origen.
6. Las respuestas no deben incluir sesiones, tokens, hashes, secretos o datos
   personales innecesarios.

## Suscripción y excepciones

Las escrituras comerciales con `workshopId` verifican la suscripción; si no
existe o está bloqueada, se rechazan. Las solicitudes y operaciones de
revisión de privacidad enumeradas arriba, excepto el intento de supresión,
conservan sus controles de sesión, origen, rol y tenant aun en solo lectura.
La aceptación sin suscripción escribible solo admite al primer propietario
invitado por plataforma si todavía no existe propietario. La activación y
reactivación pagadas permanecen deshabilitadas.

Esta matriz no demuestra cobertura completa: las rutas cuyo tenant no aparece
en la URL requieren revisión específica. En particular, el callback OAuth de
Calendar identifica el taller mediante el estado del flujo y aún debe validarse
frente a cambios de suscripción durante la autorización.
