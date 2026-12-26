## Configuración de KOTAILOR

Este proyecto implementa acceso con Google, sesiones en PostgreSQL, talleres,
clientes, catálogo, órdenes, agenda y facturación administrativa.
No se deben utilizar datos reales de clientes hasta completar los controles de
seguridad, los procedimientos de recuperación y la revisión legal.

### Consultas del portal del cliente

NestJS y Worker exponen `GET /api/client/workshops/:workshopId/catalog` y
`GET /api/client/workshops/:workshopId/contact`, con sesión vigente,
`Cache-Control: no-store` y vinculación en `customer_account_links` para la
sastrería solicitada. No basta una membresía administrativa para consultar los
datos del portal. El flujo de cliente acepta vínculos `customer_account_links`
independientes de las membresías administrativas.

El catálogo reutiliza `garment_catalog`, admite `search`, `category`, `page` y
`pageSize`, y devuelve categorías existentes, plantillas requeridas y precios
base en centavos. No expone instrucciones internas ni operaciones de escritura.
Contacto publica únicamente nombre comercial (o nombre de la sastrería), logo,
teléfono, correo y dirección registrada de `workshop_billing_profiles`; no
devuelve RNC, razón social, sello ni campos de auditoría. Los datos no
configurados son nulos. No se añaden campos ficticios de WhatsApp, horarios,
redes, imágenes de servicios o existencias, ni se requieren migraciones nuevas.

La suite aislada `worker/portal/integration.test.ts` comprueba ambas
implementaciones contra PostgreSQL temporal, sin cargar la configuración de
producción:
`$env:RUN_WORKER_DB_INTEGRATION='true'; npm run test:worker -- worker/portal/integration.test.ts`.
Requiere Docker y la imagen local `postgres:17-alpine`.

El CI ejecuta las pruebas del Worker sin base de datos y su smoke Workerd con
respuestas sintéticas de Prisma. Las suites de integración Worker con PostgreSQL
quedan omitidas salvo que se habiliten explícitamente en una base desechable;
el smoke no verifica conectividad con el proveedor real.

### Acceso con Google en desarrollo

1. Copia `.env.example` a `.env` en la raíz del backend. `.env` está excluido
   de Git; no compartas sus valores ni pegues secretos en archivos versionados.
2. En `.env`, configura `GOOGLE_CLIENT_ID` y `GOOGLE_CLIENT_SECRET` con los
   valores de un cliente OAuth de tipo aplicación web de Google Cloud.
3. En Google Cloud, registra como URI de redirección autorizada exactamente
   `http://localhost:3000/api/auth/google/callback` para desarrollo. Si la
   pantalla de consentimiento está en modo de prueba, agrega las cuentas
   autorizadas como usuarios de prueba.
4. Genera un valor secreto aleatorio para `SESSION_SECRET` (mínimo 32
   caracteres). Puedes generar uno localmente con
   `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`
   y copiarlo directamente a `.env`, sin enviarlo a un chat.
5. Configura `DATABASE_URL` con una conexión PostgreSQL privada. Para el
   contenedor opcional incluido, configura también `POSTGRES_PASSWORD`,
   `POSTGRES_USER`, `POSTGRES_DB` y `POSTGRES_PORT` en `.env`; usa esos mismos
   valores en `DATABASE_URL`. El puerto 55432 es el valor sugerido para evitar
   conflictos con otras instalaciones. Codifica los caracteres reservados de
   usuario y contraseña al formar la URL.
6. Inicia Docker Desktop si utilizas el contenedor incluido y ejecuta:

   ```powershell
   docker compose -p kotailor-local up -d --wait
   npm run db:migrate
   npm run start:dev
   ```

7. En otra terminal, desde el frontend, ejecuta `npm start` y abre
   `http://localhost:4200`. El proxy de desarrollo envía `/api` al backend.
   Usa `localhost` de forma consistente; no mezcles `localhost` y `127.0.0.1`
   porque las cookies de sesión dependen del nombre de host.

   ### Solicitudes públicas mediante Zoho Mail

   La página de acceso permite solicitar la creación de una sastrería; la página
   principal incluye un formulario independiente para solicitar información.
   `POST /api/public/requests` valida los datos, exige el origen frontend y aplica
   un límite de 15 solicitudes por minuto por IP. Las solicitudes se envían al
   buzón configurado; no crean cuentas, talleres ni permisos. Un administrador
   debe revisar cada solicitud de acceso. Por ahora, el inicio de sesión exige
   que la cuenta ya pertenezca a una sastrería; los flujos de invitación, acceso
   root y clientes sin membresía quedan pendientes de refinamiento. Tras enviar
   la notificación al equipo, se intenta
   enviar al solicitante una confirmación automática desde el remitente configurado
   para confirmaciones.
   Si no se puede confirmar este segundo envío, la interfaz avisa sin pedir que se
   reenvíe la solicitud. Que Zoho acepte un correo no garantiza su entrega.

   Antes de habilitar los formularios:

   1. Aplica las migraciones, incluida `037_zoho_mail_tokens.sql`, con
      `npm run db:migrate`. El Worker también necesita `036_worker_rate_limits.sql`.
   2. En la consola de Zoho registra un cliente OAuth de tipo Server-based
      Application con la URI `http://localhost:3000/api/auth/zoho/callback`.
      En el `.env` local configura `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET`,
      `ZOHO_REDIRECT_URI` con esa misma URI. Define `ZOHO_REGION` con la región
      de tu cuenta (`us`, `eu`, `in`, `au`, `jp` o `ca`) o configura ambos
      `ZOHO_ACCOUNTS_DOMAIN` y `ZOHO_API_DOMAIN` para la misma región, por
      ejemplo `https://accounts.zoho.com` y `https://mail.zoho.com`. Si configuras
      región y dominios, deben coincidir. No compartas credenciales.
   3. Con el puerto 3000 libre y el backend detenido, ejecuta desde esta carpeta:

      ```powershell
      npm run zoho:authorize
      ```

      Abre en el navegador la dirección local indicada en la terminal y autoriza
      la cuenta remitente. El asistente solicita únicamente
      `ZohoMail.messages.CREATE`, guarda el refresh token en `.env` sin mostrarlo
      y, si falta, genera `ZOHO_MAIL_CACHE_KEY`. No reemplaza un refresh token
      existente. El archivo debe existir antes de ejecutar el comando. Después
      puedes iniciar nuevamente el backend.
   4. Configura `ZOHO_MAIL_ACCOUNT_ID` con el identificador numérico de la cuenta
      de Zoho Mail, `ZOHO_MAIL_FROM` con el remitente autorizado del aviso interno,
      `ZOHO_MAIL_CONFIRMATION_FROM` con el remitente autorizado de confirmaciones
      y `ZOHO_MAIL_TO` con el buzón donde el equipo recibirá las solicitudes.
      Ambos remitentes deben estar asociados a la cuenta autorizada.
      El asistente no consulta el identificador: la
      [API de cuentas de Zoho Mail](https://www.zoho.com/mail/help/api/get-all-users-accounts.html)
      requiere un alcance adicional de lectura. Consulta también la
      [guía OAuth de Zoho Mail](https://www.zoho.com/mail/help/api/using-oauth-2.html)
      y la [API de envío](https://www.zoho.com/mail/help/api/post-send-an-email.html).
   5. Mantén `ZOHO_MAIL_CACHE_KEY` (32 bytes en base64url sin relleno) como secreto
      y usa la misma clave en todas las instancias; al cambiarla se renovará el
      token de acceso. Para producción configura los valores correspondientes
      mediante el gestor de secretos del servidor; el `.env` local no se despliega
      automáticamente.
   6. En Cloudflare configura los secretos y variables correspondientes en el
      Worker, sin incorporarlos al frontend ni a Git. Sin configuración o ante un
      fallo del aviso interno, el endpoint devuelve 503 y no anuncia un envío
      exitoso. Si el aviso interno se acepta pero no se puede confirmar el correo
      al solicitante, responde 202 con `confirmationSent: false`.
      La firma de KOTAILOR se incluye como HTML en la confirmación y no modifica
      la firma del buzón.
      Los registros indican si falta alguna variable o si falló la autorización,
      conexión o entrega, sin registrar valores de configuración ni solicitudes.
      Una interrupción durante el envío puede dejar el resultado incierto: revisa
      el buzón antes de reenviar. Que Zoho acepte el envío no garantiza la entrega.

   Los datos del formulario se envían como correo HTML mediante HTTPS a través de
   Zoho Mail; la firma de la confirmación usa una imagen pública del frontend, que
   debe desplegarse antes que el backend y puede estar bloqueada por el cliente
   de correo. La
   base de datos solo conserva el token temporal cifrado, no las solicitudes. El
   acceso al buzón, la retención de correos y las políticas de privacidad deben
   revisarse antes del uso real. El límite por IP no reemplaza protección de
   abuso a nivel de plataforma: las confirmaciones se envían a direcciones no
   verificadas, por lo que se requieren controles adicionales antes de habilitar
   los formularios públicamente. La prueba `npm run worker:calendar-db-smoke`
   comprueba también los dos formularios, la renovación concurrente y el cifrado
   contra PostgreSQL desechable y respuestas sintéticas; no contacta a Zoho.

El inicio de sesión lleva a `/inicio`. Con un taller seleccionado se
pueden listar, buscar y crear clientes desde `/clientes`; las operaciones
comprueban la membresía del taller y las escrituras verifican el origen.
Todos los roles actuales del taller tienen acceso a estos datos. La búsqueda
devuelve hasta 100 resultados; para encontrar otros se debe ajustar el filtro.
No se crean clientes de ejemplo automáticamente. La ficha permite guardar
versiones verificadas de medidas en centímetros para pantalón de damas, camisas,
chaquetas y vestidos. Cada versión registra al usuario verificador y conserva
las anteriores por prenda. Todos los miembros del taller pueden verificar.
La edición de la ficha está disponible únicamente para el propietario y el
encargado, con revisión para rechazar cambios concurrentes. El correo se
excluye de esta edición y se cambia mediante el procedimiento de verificación
descrito abajo. La API requiere las migraciones `043_customer_profile_revision.sql`
y `044_customer_email_changes.sql`.

Los propietarios y encargados pueden consultar y registrar costos directos en
`/api/workshops/:workshopId/orders/:orderId/production-costs`. Los materiales
descuentan existencias y conservan su costo histórico; las correcciones son
compensatorias y registran si se devuelve el material. Mano de obra, servicios
externos y otros costos se registran por separado. El historial es paginado y
su resumen corresponde a una lectura consistente. El reporte ejecutivo muestra
los costos actuales de órdenes creadas en el período y los gastos operativos
de todo el taller por separado. Requiere `046_order_production_costs.sql`,
aplicada a la base local autorizada, pero no a producción.
El catálogo de `/servicios` permite buscar, crear y editar servicios para el
taller, con precio en centavos de DOP, clasificación tributaria y plantillas de
medidas. Todos los miembros pueden crear entradas. El sistema no determina la
clasificación fiscal, calcula impuestos ni emite comprobantes; el taller debe
confirmar el tratamiento aplicable. Los cambios concurrentes se rechazan para
evitar sobrescrituras. La categoría de lavandería no admite plantillas de medidas
corporales; la ruta anterior `/prendas` redirige a `/servicios`.

En `/ordenes` se pueden crear y consultar órdenes con un cliente, una entrada
del catálogo y una versión verificada por cada plantilla de medidas requerida.
Cada orden admite una cantidad entera de 1 a 1.000.000; el subtotal es el
precio unitario en centavos multiplicado por esa cantidad. Las órdenes
históricas conservan su importe y cantidad 1. Las solicitudes antiguas que
omiten `quantity` también conservan cantidad 1.
Se conserva una copia de las medidas, del precio y de la tasa utilizada. El
propietario puede configurar la tasa de ITBIS del taller; los demás miembros
no pueden modificarla. Si no está configurada para una orden gravada, se
advierte y se guarda el impuesto y total como no calculados, no como cero.
Configurar o cambiar la tasa no modifica órdenes anteriores. El propietario puede
confirmar `POST /api/workshops/:workshopId/orders/apply-pending-itbis` con la tasa
guardada en `itbisBasisPoints`. Si la tasa coincide con la actual, se completan
las órdenes gravadas pendientes y sus borradores vinculados en una transacción.
Los borradores conservan su numeración y registran una nueva revisión. El ajuste
no cambia órdenes ya calculadas ni facturas emitidas. Las fechas y horas
de entrega corresponden a `America/Santo_Domingo`. Todos los miembros actuales
pueden crear y consultar órdenes. Propietarios y encargados pueden avanzar o
retroceder una etapa a la vez, incluso revertir una entrega a «Lista para
entregar». Cada cambio se guarda transaccionalmente con autor, fecha y estados;
los cambios concurrentes se rechazan. La ficha muestra los 100 cambios más
recientes. Los propietarios y encargados pueden registrar cobros parciales y
devoluciones en cada orden con total calculado. Se bloquean sobrepagos y
devoluciones superiores al cobro original, incluso con solicitudes concurrentes;
los movimientos conservan autor y motivo de devolución. El resumen de `/pagos`
se obtiene de los movimientos reales y presenta cobros del día y mes, cuentas
por cobrar y hasta 100 movimientos recientes; los cobros pueden guardar una
referencia opcional. No se procesan pagos en línea ni se emiten comprobantes fiscales. No hay edición de órdenes; la determinación de impuestos debe ser revisada por
el taller y sus asesores.
La vista `/produccion` consulta las órdenes sin entregar por etapa y muestra
hasta 20 por etapa, ordenadas por fecha de entrega, con sus totales reales. Para
localizar otras órdenes se utiliza la búsqueda; las tareas individuales todavía
no están disponibles. El filtro semanal comprende de lunes a
domingo en `America/Santo_Domingo` y no incluye entregas de semanas anteriores.
El filtro de responsable usa el identificador de la cuenta asignada; las
asignaciones antiguas que solo conservan un nombre se agrupan por separado y
no se atribuyen automáticamente a una cuenta.
El backend incluye una primera etapa de invitaciones de administradores:
un administrador de plataforma puede crear un taller e invitar a su primer
administrador, o autorizar a una persona a crear un taller; el propietario puede
invitar a otro administrador. Los enlaces vencen después de 168 horas, solo
puede aceptarlos la cuenta Google del correo indicado y el servidor almacena
únicamente el hash del token. La aceptación y la concesión del permiso se
registran transaccionalmente. La aplicación permite generar y aceptar estas
invitaciones y seleccionar un taller. Tras crear una invitación, Nest y Worker
intentan enviarla mediante Zoho y devuelven el enlace para compartirlo de forma
segura. `delivery: accepted` indica aceptación por el proveedor, no entrega;
`not_confirmed` permite compartir el enlace o generar otro. La entrega real
requiere validar Zoho con destinatarios de prueba autorizados.

El propietario puede invitar empleados a su propia sastrería mediante
`POST /api/workshops/:workshopId/staff-invitations` con `{ "email": "..." }`.
Se reutiliza la aceptación de invitaciones existente y se asigna el rol
operativo `staff`, sin permisos para invitar al equipo ni gestionar pagos o
facturas. La invitación consume un cupo al aceptarse y no reserva cupos antes;
el límite del plan se verifica al emitir y al aceptar. No puede reemplazar un
rol administrativo existente por `staff`. Con `resend: true` se invalidan los
enlaces pendientes anteriores del mismo correo en la sastrería.
La migración `045_workshop_employees.sql` conserva un registro de empleados
actuales y de invitaciones aceptadas. Propietarios y encargados consultan
`GET /api/workshops/:workshopId/employees` con paginación; solo el propietario
puede retirar un acceso mediante
`POST /api/workshops/:workshopId/employees/:employeeId/remove` con `{}`.
La baja elimina la membresía de ese taller, libera el cupo e invalida las
invitaciones de membresía pendientes para el correo actual; conserva la
identidad, las asignaciones históricas, las relaciones con otros talleres y
los vínculos de cliente. La reactivación exige una nueva invitación. Se
registran las concesiones y bajas nuevas, no un historial retroactivo completo.
Esta versión requiere la migración 045 antes de iniciar la API.

Los administradores y encargados del taller también pueden invitar clientes
desde una ficha existente con correo válido. La invitación solo autoriza la
vinculación de esa ficha con la cuenta de Google correspondiente; no permite
seleccionar ni crear otra ficha.
Una cuenta puede vincularse a distintos talleres, con una ficha por taller. La
invitación vence a las 168 horas. La reemisión con `resend: true` invalida los
enlaces pendientes de esa ficha. El acceso y el inicio del portal muestran los talleres
vinculados a la sesión y permiten consultar las últimas medidas verificadas de la
ficha vinculada en cada taller. La lista del portal requiere al menos un vínculo
como cliente; ser administrador no concede acceso a datos de otros clientes.
Una cuenta con ambos perfiles solo puede consultar sus propias fichas vinculadas.

`GET /api/workshops/:workshopId/invitations` lista el historial paginado de la
sastrería con `kind=all|customer|team` y `status=all|pending|accepted|revoked|inactive`.
El propietario consulta clientes y equipo; el encargado, solo clientes. El estado
`inactive` filtra tanto vencidas como revocadas. Las revocaciones nuevas se
identifican con actor y fecha; las anteriores pueden aparecer como vencidas o
reemplazadas sin registro. Pendiente no garantiza que el emisor conserve permisos
ni que exista cupo. La migración `047_invitation_delivery_and_revocation.sql`
conserva el resultado observado del envío, no la entrega en el buzón; está
aplicada a la base local autorizada, no a producción. Los
registros anteriores y los fallos al guardar el resultado aparecen sin registro.
No se devuelven tokens ni enlaces en el historial.
Soporte puede consultar `GET /api/admin/invitations` con filtro de estado y
paginar las invitaciones emitidas por plataforma. Mediante
`POST /api/admin/invitations/:invitationId/resend` (cuerpo `{}`) puede renovar
una invitación no aceptada sin crear otra sastrería; se invalidan los enlaces
pendientes anteriores del mismo destinatario y alta. Ambas rutas exigen
permisos de plataforma.

La migración `041_customer_invitation_revocation.sql` permite consultar y
revocar los enlaces pendientes y vigentes de una ficha mediante
`GET /api/workshops/:workshopId/customers/:customerId/customer-invitations` y
`POST /api/workshops/:workshopId/customers/:customerId/customer-invitations/revoke`
(cuerpo `{}`). Solo propietarios y encargados autorizados de la sastrería pueden
usarlos. Se registran actor y fecha de revocación; no se revocan invitaciones ya
aceptadas ni se suspende un vínculo activo. La auditoría transversal sigue
pendiente. Aplica la migración antes de usar estas rutas.

La migración `048_workshop_audit_events.sql` registra cada edición confirmada de
ficha en la misma transacción: sastrería, actor, ficha, fecha y nombres de campos
modificados, sin guardar sus valores. `GET /api/workshops/:workshopId/audit-events`
reúne esas ediciones con eventos existentes de acceso, invitaciones, cambios de
estado de órdenes, revisiones de facturas, pagos, gastos, movimientos de
inventario y costos de producción. No devuelve destinatarios, tokens,
descripciones ni snapshots de esas operaciones.
Solo el propietario o encargado de la misma sastrería pueden consultarlos;
soporte no obtiene acceso implícito. La vista es parcial y no reconstruye
ediciones anteriores. Los eventos nuevos son append-only y sus referencias
impiden borrar la sastrería o el actor mientras existan. La política inicial de
retención se documenta en el workspace, pero aún no hay procesos de purga,
anonimización o bloqueo legal implementados. Antes de implementar una baja o
supresión se deberá resolver explícitamente esta dependencia.
Aplicar la migración antes de iniciar la nueva versión de la API.
La migración `049_audit_tax_settings.sql` amplía ese historial con los valores
anterior y nuevo de la tasa configurada para órdenes y de la opción de facturas
sin impuesto. Solo registra cambios efectivos; ambos ajustes siguen reservados
al propietario. No determina el tratamiento fiscal del taller.

Para limitar la API Nest a la máquina local durante desarrollo, inicia el
proceso con `API_BIND_HOST=localhost`. Si no se configura, se conserva el
comportamiento de escucha anterior; en despliegues el host debe configurarse
según la infraestructura aprobada.

La migración `042_customer_portal_suspension.sql` permite al propietario
suspender y reactivar un vínculo mediante
`GET /api/workshops/:workshopId/customers/:customerId/portal-access` y
`POST /api/workshops/:workshopId/customers/:customerId/portal-access/suspend`
o `/reactivate` (cuerpo `{}`). La suspensión cierra todas las sesiones del
portal de esa persona, incluidas las asociadas con otros talleres, sin cerrar
sus sesiones administrativas. El vínculo y los borradores se conservan; otras
vinculaciones siguen habilitadas al iniciar una nueva sesión. La reactivación
exige el mismo correo y no permite eludir una suspensión por cambio de correo.
Aplica la migración antes de iniciar la nueva versión de la API.

El propietario o encargado puede solicitar un cambio de correo mediante
`POST /api/workshops/:workshopId/customers/:customerId/email-change` con
`{ "newEmail": "..." }`; el mismo endpoint con `GET` informa su estado.
La solicitud suspende el vínculo, revoca invitaciones pendientes y cierra las
sesiones del portal de la persona en todos sus talleres. Zoho envía un enlace
de un solo uso, válido 24 horas, al nuevo correo y un aviso sin enlace al
anterior. La persona debe autenticarse con la cuenta de Google del nuevo correo.
Si el vínculo ya estaba suspendido manualmente, sigue suspendido al verificar.
Una ficha sin vínculo no obtiene acceso al portal por verificar su correo.
El estado `accepted` significa aceptación por el proveedor, no entrega;
`not_confirmed` exige atención y permite solicitar un enlace nuevo. Un fallo del
aviso al correo anterior se registra, pero no impide verificar el nuevo.
Esta versión requiere `044_customer_email_changes.sql` antes de iniciar la API.
La migración y el envío con Google y Zoho reales requieren validación y
autorización en cada entorno antes de su uso.
Los borradores personales se guardan por ficha y
prenda, sin compartirlos con el taller ni alterar versiones verificadas. Un
borrador completo y guardado se puede enviar con confirmación explícita. Solo
puede existir un envío pendiente por ficha y prenda. El personal autorizado
puede revisarlo y crear una nueva versión verificada; el envío original y las
versiones anteriores se conservan, sin modificar las órdenes existentes. Al
revocar el vínculo se eliminan sus borradores y el cliente pierde acceso a sus
envíos. El portal permite gestionar las citas propias; las solicitudes de compra
del portal están pendientes.

### Facturación administrativa

Las migraciones `025_administrative_invoices.sql`,
`026_invoice_payment_links.sql` y `027_invoice_issued_total_constraint.sql`
crean los perfiles de facturación, secuencias internas por taller, facturas,
conceptos, revisiones y vínculos al ledger de cobros existente. Ejecuta
`npm run db:migrate` antes de iniciar el backend.

La migración `030_optional_invoice_tax.sql` registra el modo y la tasa histórica
sin recalcular facturas existentes. `PUT /api/workshops/:workshopId/invoice-tax-settings`
permite únicamente al propietario activar las facturas manuales sin ITBIS.
La creación y emisión validan el permiso; las emitidas no cambian cuando se
desactiva. Las facturas vinculadas conservan los importes y el tratamiento de la orden.
Reportes y el panel financiero agregan las facturas emitidas por modo de ITBIS.
La migración `028_payment_reference.sql` agrega la referencia opcional de pago
para recibos y transferencias. La migración `029_invoice_reissue_after_void.sql`
permite emitir una nueva factura de orden después de anular la anterior, siempre
que los cobros netos de la factura anulada hayan sido reembolsados.
Propietarios y encargados pueden crear borradores manuales o desde una orden,
editar borradores con control de versión, emitirlos o anularlos con motivo.
Los números anulados nunca se reutilizan y cada orden conserva como máximo una
factura activa.
`GET /api/workshops/:workshopId/orders?invoiceEligible=true` filtra antes de
paginar las órdenes con saldo neto positivo o ITBIS pendiente y sin factura
activa. La creación vuelve a comprobar el saldo bajo bloqueo de la orden, por
lo que rechaza órdenes pagadas o de total cero aunque el selector estuviera
desactualizado. Una factura desde orden conserva cantidad y precio unitario.
La tasa se guarda como snapshot por línea; si no está configurada, el total
queda sin calcular y la emisión se bloquea. Los cobros anteriores se enlazan a
la factura de la orden en la misma transacción; los pagos posteriores usan ese
mismo ledger e idempotencia.

El perfil fiscal se consulta y guarda en `GET/PUT /api/workshops/:workshopId/billing-profile`.
Solo el propietario puede guardarlo. Un guardado admite los campos fiscales y
ambas imágenes (PNG/JPG/JPEG, hasta 60 KB cada una) en una sola operación atómica.
La ruta admite hasta 180 KB de JSON para las dos imágenes codificadas en base64.
Al emitir una factura, se copian el perfil, logo y sello vigentes dentro de la
misma transacción de emisión y su revisión. No se actualizan facturas ya emitidas
ni se sustituyen imágenes ausentes por recursos institucionales de la aplicación.
El sello, cuando existe, aparece junto al total de la factura PDF, sin bloque de
firma ni espacio reservado cuando falta. Ningún ticket incluye sello; los
recibos de pago y devolución tampoco incluyen código QR.

El nombre comercial es el nombre de la sastrería en todo el sistema. Se utiliza
`workshops.name` como nombre canónico y el guardado fiscal sincroniza su copia en
`workshop_billing_profiles.trade_name` en la misma operación atómica. La migración
`033_workshop_commercial_name.sql` adopta los nombres comerciales existentes sin
modificar snapshots de facturas. Si no había nombre comercial, conserva el nombre
actual de la sastrería. La razón social se mantiene como un dato fiscal diferente.
El detalle devuelve `fiscalDataMissing` con los datos ausentes en el snapshot,
no en el perfil actual. Esto permite advertir sobre facturas históricas
incompletas sin completarlas silenciosamente ni modificar documentos emitidos.

Los PDF conservan los datos históricos de la factura e incluyen la leyenda
“DOCUMENTO ADMINISTRATIVO - NO CONSTITUYE UN COMPROBANTE FISCAL AUTORIZADO POR
LA DGII”. No se emiten NCF/e-CF ni se realizan integraciones con DGII. El
perfil fiscal y la clasificación de ITBIS no constituyen asesoría ni validación
tributaria; deben ser confirmados por el taller con su asesor.

La eliminación de clientes y los reportes fiscales siguen fuera del
alcance de esta fase. El resumen ejecutivo de taller está disponible en
`GET /api/workshops/:workshopId/reports/executive`; solo propietarios y
encargados pueden consultarlo. Requiere `from` y `to` en formato `YYYY-MM-DD`
(máximo 366 días) y acepta `customerId` y `status` opcionales. Calcula ventas
desde órdenes, facturación administrativa desde facturas emitidas, ingresos
desde cobros netos de devoluciones, clientes, órdenes y prendas solicitadas.
Los importes usan centavos y las fechas operativas usan `America/Santo_Domingo`.
No incluye informes fiscales ni se debe interpretar como información autorizada
por la DGII. El catálogo no usa las existencias para disponibilidad de servicios u órdenes.
El módulo básico de inventario almacena materiales y saldos, pero no define
mínimos ni integra consumo con producción; los reportes no presentan esos
indicadores como cero.

### Gastos e inventario básico

La sección `GET /api/workshops/:workshopId/expense-categories`,
`GET|POST /api/workshops/:workshopId/expenses` y las rutas
`/api/workshops/:workshopId/inventory/*` están limitadas a propietarios y
encargados del taller. La migración `038_expenses_inventory.sql` crea categorías
y gastos operativos separados de las recepciones de materiales y de los pagos
a proveedores. Los importes se expresan en centavos DOP; los registros llevan
claves idempotentes y snapshots.

Los materiales conservan unidad base y presentaciones compatibles de longitud,
masa, volumen o conteo. Las recepciones confirman líneas, impuestos informados
con decisión explícita por línea, cargos prorrateados por mayores residuos,
movimientos inmutables y costo promedio móvil en una transacción. Las salidas
normales no alteran el costo promedio y no pueden generar saldo negativo. Una
compensación vinculada revierte exactamente una vez la cantidad y el costo
registrados en el movimiento original y recalcula el promedio según el valor
restante. Una entrada manual no vinculada exige costo total indicado por el usuario.

Los pagos parciales se vinculan a una recepción, actualizan el total pagado y
saldo pendiente calculados desde el historial, y bloquean excedentes bajo
concurrencia. Los pagos confirmados son append-only. Ninguna recepción crea un
gasto operativo ni pago crea un movimiento de inventario. Esta fase no agrega
órdenes de compra, proveedores maestros, conciliación, adjuntos, mínimos,
consumo por producción, rentabilidad ni clasificación/cálculo fiscal. La
migración no se aplica automáticamente: sigue el procedimiento versionado
habitual y no se desplegó durante esta implementación.

Las pruebas focalizadas del servicio están en
`src/inventory/inventory-math.spec.ts` y `src/inventory/inventory.schema.spec.ts`.
La integración Worker con PostgreSQL aislado cubre el prorrateo, snapshots,
idempotencia, autorización, saldo negativo, pagos concurrentes y trazabilidad
en `worker/finance/inventory.integration.test.ts`; requiere
`RUN_WORKER_DB_INTEGRATION=true` y la imagen local `postgres:17-alpine`.
El campo de autorización de contacto solo registra una elección; aún no existe
un procedimiento de gestión o auditoría de consentimientos.

El acceso solicita únicamente los permisos `openid`, `email` y `profile`.
Google Calendar requiere autorización separada.
El intercambio con Google valida `state`, PKCE, `nonce`, firma, audiencia y correo
verificado; no conserva los tokens de acceso de inicio de sesión. Las sesiones se guardan en la base
de datos con cookie `HttpOnly`, `SameSite=Lax` y duración máxima de ocho horas.

Propietarios y encargados pueden autorizar Calendar por separado, listar sus
calendarios con permisos de escritura y elegir uno. Los tokens de actualización
se almacenan cifrados. No hay sincronización de citas y no se permite cambiar
el calendario seleccionado hasta implementar el traslado seguro de eventos.
La desconexión invalida autorizaciones pendientes, elimina las credenciales
locales y conserva los eventos de Google. El usuario puede revocar el permiso
desde la configuración de seguridad de Google.

Su configuración es opcional y debe incluir ambas variables:
`GOOGLE_CALENDAR_REDIRECT_URI` y `CALENDAR_TOKEN_KEY`. Para desarrollo, la URI es
`http://localhost:3000/api/calendar/google/callback`; regístrala en el
cliente OAuth de Google. La clave debe ser
aleatoria, de 32 bytes en base64url; puede generarse localmente con
`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
Guárdala en un gestor de secretos y respáldala de forma segura: perderla o
cambiarla impedirá descifrar tokens guardados con la clave anterior. Nunca la
compartas por chat ni la guardes en el repositorio. La autorización de Calendar
solicita permisos para listar calendarios y gestionar eventos; estos permisos
alcanzan todos los calendarios accesibles por la cuenta autorizada.

La agenda permite consultar, crear, reprogramar y cancelar citas. Las API
autorizan a propietarios y encargados, o a clientes vinculados para su propia
ficha; el portal permite a clientes vinculados consultar, agendar, reprogramar y
cancelar sus propias citas. PostgreSQL impide
solapamientos para un responsable, incluso entre sastrerías, mediante `btree_gist`.
Las citas canceladas no bloquean horarios. Solo se comprueban conflictos con
citas de KOTAILOR, no con eventos externos de Google.

Existen componentes y pruebas de sincronización, reconciliación y traslado,
pero el procesador no se inicia y la API rechaza cambios de calendario. Una
petición remota que termine tarde después de perder la conexión a PostgreSQL
puede producir eventos huérfanos incluso tras comprobar dos veces su ausencia;
no se debe activar la cola hasta resolver y validar este caso. Se probó
aisladamente la creación y eliminación de un evento sintético real; eso no
constituye una prueba integral de la cola ni del traslado.

#### Calendar en Cloudflare Workers

El port Hono conserva las ocho rutas de Calendar, sus códigos HTTP, sesiones,
roles de propietario/encargado, comprobación de origen, autorización de un solo
uso vinculada a la sesión, PKCE y validación de identidad y permisos de Google.
Las llamadas a Google usan `fetch` con tiempo límite y sin seguir redirecciones.
El cifrado AES-256-GCM conserva el formato y el contexto por taller del backend
NestJS; la clave debe ser la misma para leer conexiones existentes.

Las variables opcionales del Worker son `GOOGLE_CALENDAR_REDIRECT_URI` y
`CALENDAR_TOKEN_KEY`, además de la configuración de acceso y base de datos.
En producción, la URI debe ser exactamente
`https://tailor-api.kolectiv.com.do/api/calendar/google/callback`.
Ambas variables deben estar presentes o ambas ausentes. Configuraciones ausentes
o inválidas devuelven 503 para Calendar sin exponer claves ni tokens.
No se han creado secretos ni cambiado la configuración de Google o Cloudflare.

Los servicios de sincronización, reintentos, reconciliación y traslado también
son compatibles con el Worker, pero **no hay cron, consumidor ni arranque
automático de la cola** y la API sigue rechazando el cambio de calendario.
Se conserva el bloqueo de seguridad descrito arriba. Las rutas de prueba que
ejercitan estos servicios solo existen en una entrada de pruebas separada,
no en el Worker de producción.

Con Docker Desktop y la imagen local `postgres:17-alpine`, se puede verificar el
port sin leer `.env`, acceder a cuentas reales ni desplegar:

```powershell
npm run test:worker -- worker/calendar
npm run worker:calendar-db-smoke
```

La segunda prueba crea y elimina su propio PostgreSQL y un bundle temporal de
Workerd. Intercepta las llamadas a Google y Prisma Postgres con respuestas
sintéticas. Verifica autorización, cifrado compatible, concurrencia de
selección, versiones de eventos, reintentos, conflictos de propiedad,
confirmación diferida de ausencias, traslado y desconexión durante un callback.
No sustituye la validación con Prisma Postgres hospedado ni autoriza activar
la sincronización automática.

#### Limitación y mantenimiento del Worker

Antes de ejecutar el Worker, aplica `036_worker_rate_limits.sql` con el
migrador habitual. Esta migración agrega la tabla de contadores y la función
atómica `consume_worker_rate_limit`; no modifica sesiones ni datos del taller.
Sin la migración, la base de datos o `SESSION_SECRET`, las solicitudes fallan
con 503: no se desactiva el limitador ni se usa memoria local como alternativa.

El Worker conserva los límites de NestJS: 120 solicitudes por minuto por ruta
e IP y 15 para los dos inicios de Google y las cuatro rutas de creación o
preparación de invitaciones. Usa una ventana móvil de 60 segundos y, al
excederla, bloquea durante 60 segundos sin prolongar el bloqueo por cada intento.
Los contadores se comparten entre instancias mediante bloqueos de fila en
PostgreSQL. Cambiar parámetros, consultas, cookies o `X-Forwarded-For` no
crea una cuota nueva. `HEAD` comparte la cuota de `GET`; IPv6 se agrupa por
subred /64, igual que el limitador actual de NestJS.

Solo se acepta la IP que Cloudflare proporciona en `CF-Connecting-IP`; no
expongas esta entrada detrás de un proxy que permita falsificar esa cabecera.
La ausencia o invalidez de la cabecera en producción devuelve 503. Para
desarrollo local en `localhost`, con `ENVIRONMENT=development`, su ausencia
utiliza una cuota local compartida. Los contadores guardan únicamente un HMAC
por ruta e IP, no la IP original, cookies ni valores de parámetros.
Las respuestas 429 incluyen `Retry-After` y `Cache-Control: no-store`; las
permitidas incluyen `X-RateLimit-Limit`, `X-RateLimit-Remaining` y
`X-RateLimit-Reset`. Estas cabeceras están expuestas al origen frontend permitido.
Los preflights CORS no consumen cuota ni consultan la base de datos.

El Cron Trigger declarado en `wrangler.jsonc` ejecuta **solo mantenimiento**
cada 15 minutos. Elimina sesiones y contadores vencidos en lotes de 1.000,
con hasta 10 lotes por tabla y ejecución. `FOR UPDATE SKIP LOCKED` evita
bloquear renovaciones concurrentes o procesar las mismas filas simultáneamente;
las filas activas o bloqueadas se conservan. Si queda un lote completo, se
registra `moreMayRemain` para que las siguientes ejecuciones continúen.
Los fallos se registran sin detalles de conexión y hacen fallar el evento
programado. No se inicia la cola de Calendar.

```powershell
npm run test:worker -- worker/protections
npm run worker:protections-db-smoke
```

La segunda prueba usa dos instancias de Workerd y un PostgreSQL desechable.
Comprueba los umbrales exactos bajo concurrencia, expiración de ventanas y
bloqueos, 503 ante fallos de almacenamiento y el Cron Trigger real con más de
10.000 sesiones vencidas y una renovación concurrente. No lee `.env` ni
requiere acceso a Cloudflare. El coste y la latencia de una operación adicional
de PostgreSQL por solicitud deben medirse con el proveedor hospedado antes de
desplegar; este limitador no sustituye la protección de tráfico de Cloudflare.

En producción, usa HTTPS en el frontend y el backend, configura
`FRONTEND_ORIGIN=https://tailor.kolectiv.com.do`,
`API_ORIGIN=https://tailor-api.kolectiv.com.do` y registra
`GOOGLE_REDIRECT_URI=https://tailor-api.kolectiv.com.do/api/auth/google/callback`
en Google. Las cookies de sesión se originan en el host del backend; el frontend
debe enviar credenciales a ese origen y el backend permitir solo su origen
explícito mediante CORS. Almacena los secretos en un gestor seguro y configura
`TRUST_PROXY` solo para proxies de confianza. El limitador de NestJS actual usa
memoria local y no es suficiente para múltiples instancias; se requiere
almacenamiento compartido antes de desplegar horizontalmente.
Configura TLS para PostgreSQL y backups con restauración comprobada.

Los términos y la política de privacidad disponibles en el frontend son
**borradores**, no documentos legales definitivos. Deben completarse y revisarse
por profesionales competentes en República Dominicana antes de operar.
La implementación actual no certifica el cumplimiento de DGII ni emite e-CF.

### Pruebas

```powershell
npm test
npm run test:e2e
npm run build
npm run lint
```

Las pruebas HTTP de acceso sustituyen Google y la base de datos por dobles de
prueba; no reemplazan la validación con PostgreSQL y proveedores reales. Las
pruebas de integración Nest crean datos que incluyen historiales inmutables:
requieren una base local desechable y no borran sus registros individualmente.
No se deben ejecutar contra la base de la aplicación.

Crea una base sintética vacía con nombre `kotailor_invitation_test_` seguido de
32 caracteres hexadecimales minúsculos y aplícale las migraciones. Configura
explícitamente los valores sintéticos que exige la aplicación, establece
`RUN_DB_INTEGRATION=true`, `RUN_DB_INTEGRATION_ISOLATED=true` y
`TEST_DATABASE_URL` con la URL de esa base local; luego ejecuta
`npm run test:e2e`. Las suites no cargan `.env` y utilizan la URL de prueba,
no `DATABASE_URL`. Al finalizar, elimina únicamente la base desechable y su
rol de prueba. `RUN_COSTS_HTTP_INTEGRATION=true` requiere otra base sintética
vacía, `KOTAILOR_TEST_DATABASE` y la conexión PostgreSQL explícita en las
variables `PG*`, porque esa suite aplica sus propias migraciones. Ninguna de
estas pruebas verifica el intercambio real con Google.

Para medir lecturas sintéticas del Worker, usa otra base desechable vacía con
el mismo formato de nombre, configura explícitamente su conexión PostgreSQL y
`KOTAILOR_TEST_DATABASE`, y ejecuta `node worker/orders/workerd-db-smoke.mjs` con
`KOTAILOR_SYNTHETIC_LOAD=true` y el Worker previamente compilado. La prueba
informa p50, p95, p99 y solicitudes por segundo para 100 lecturas concurrentes
en grupos de 10; no estima la capacidad de producción. Sin
`KOTAILOR_TEST_DATABASE`, el script intenta crear un contenedor.

<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Project setup

```bash
$ npm install
```

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Observability

In production applications, observability is essential for understanding how your system behaves, detecting issues early, and maintaining reliable performance.

[NestJS Observe](https://observe.nestjs.com) automatically instruments your NestJS application, giving you deep visibility into your system with minimal setup:

- **Distributed tracing:** Follow requests across services and understand how they flow through your system.
- **Waterfall analysis:** Visualize request execution and identify slow operations, bottlenecks, and unexpected delays.
- **Performance analysis:** Analyze application performance in real time and quickly pinpoint areas that need optimization.
- **Metrics:** Track key application and infrastructure metrics to understand system health and performance trends.
- **Logging:** Centralize and correlate logs with traces and other telemetry to make debugging easier.
- **Error tracking:** Detect errors quickly and investigate their root causes with the surrounding context.
- **SLA monitoring:** Track service-level objectives and identify when your application is approaching or exceeding defined thresholds.
- **Alarms and alerts:** Set up alerts for critical errors, performance degradation, SLA violations, and other anomalies so your team can react quickly.

This project is already instrumented. To connect it, run this and approve the code it prints at [observe.nestjs.com/link](https://observe.nestjs.com/link) - signing up for free if you have no account:

```bash
$ npx @nestjs/observe link
```

It writes the app key and secret into `.env` and makes every `nest start` script (`start`, `start:dev`, `start:debug`) load it. In production, set `OBSERVE_APP_KEY` and `OBSERVE_APP_SECRET` in the environment instead.

Or do it by hand: create an application and an API key at [observe.nestjs.com](https://observe.nestjs.com), and set the pair as `OBSERVE_APP_KEY` and `OBSERVE_APP_SECRET` in the environment the app runs in.

The free plan needs no payment details and covers 300,000 events a month. You can also browse the [live demo](https://www.observe-demo.nestjs.com/dashboard) first - the whole dashboard over a busy service's data, with nothing to install.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Auto-instrument your application with [NestJS Observe](https://observe.nestjs.com). Distributed tracing, metrics, and logging made easy. Error tracking and performance monitoring for your NestJS applications.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
