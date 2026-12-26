import type { PublicRequest } from './schema.js';

const website = 'https://tailor.kolectiv.com.do';

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!);
}

function field(label: string, value: string): string {
  return `<p style="margin:0 0 10px"><strong>${label}:</strong> ${escapeHtml(value).replace(/\r\n|\r|\n/g, '<br>')}</p>`;
}

function layout(content: string): string {
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"></head>
<body style="margin:0;padding:16px;background:#ffffff;color:#34495e;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;overflow-wrap:break-word;word-break:break-word">
<div style="max-width:600px;margin:0 auto;border-top:5px solid #00a2b5;padding:24px 12px">
${content}
</div></body></html>`;
}

export function administrativeEmail(request: PublicRequest, receivedAt: Date): string {
  const date = new Intl.DateTimeFormat('es-DO', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Santo_Domingo',
  }).format(receivedAt);
  const details = request.kind === 'access'
    ? `${field('Tipo de solicitud', 'Acceso a KOTAILOR')}
${field('Sastrería', request.workshopName)}
${field('Dirección', request.address)}`
    : `${field('Tipo de solicitud', 'Información sobre KOTAILOR')}
<h2 style="margin:24px 0 10px;color:#00778d;font-size:18px">Descripción de la necesidad</h2>
<p style="margin:0 0 16px">${escapeHtml(request.message).replace(/\r\n|\r|\n/g, '<br>')}</p>`;

  return layout(`<p style="margin:0 0 20px;color:#101f3a;font-size:22px;font-weight:bold">KOTAILOR</p>
<h1 style="margin:0 0 14px;color:#00778d;font-size:24px">Nueva solicitud de KOTAILOR</h1>
<p>Se ha recibido una nueva solicitud a través del sitio web de KOTAILOR.</p>
<h2 style="margin:24px 0 10px;color:#00778d;font-size:18px">Información del contacto</h2>
${field('Nombre', request.contactName)}
${field('Correo electrónico', request.email)}
${field('Teléfono', request.phone)}
<h2 style="margin:24px 0 10px;color:#00778d;font-size:18px">Información de la solicitud</h2>
${details}
<hr style="border:0;border-top:1px solid #d5dce1;margin:24px 0 16px">
<p style="margin:0 0 6px">Fecha de recepción: ${escapeHtml(date)} (hora de Santo Domingo)</p>
<p style="margin:0 0 24px">Origen: Formulario de contacto — <a href="${website}" style="color:#00778d">tailor.kolectiv.com.do</a></p>
<p style="margin:0"><strong>KOTAILOR</strong><br>Sistema automático de notificaciones corporativas.</p>`);
}

export function confirmationEmail(request: PublicRequest): string {
  const accessNote = request.kind === 'access'
    ? '<p>El acceso a KOTAILOR requiere una invitación tras la revisión de la solicitud.</p>'
    : '';
  return layout(`<p style="margin:0 0 28px;color:#101f3a;font-size:22px;font-weight:bold">KOTAILOR</p>
<p>Hola, ${escapeHtml(request.contactName)}:</p>
<p>Gracias por contactar con KOTAILOR.</p>
<p>Hemos recibido correctamente tu solicitud de proyecto. Nuestro equipo revisará la información y se pondrá en contacto contigo para conocer mejor tus necesidades y conversar sobre cómo podemos ayudarte.</p>
<h1 style="margin:24px 0 10px;color:#00778d;font-size:20px">¿Qué sigue?</h1>
<ol style="padding-left:40px">
<li>Revisaremos los detalles de tu solicitud.</li>
<li>Evaluaremos tus necesidades.</li>
<li>Te contactaremos para dar seguimiento.</li>
</ol>
${accessNote}
<p>Agradecemos tu interés y la oportunidad de colaborar contigo.</p>
<div style="margin:24px 0;padding-left:16px;border-left:4px solid #00a2b5">
<p style="margin:0 0 4px;color:#101f3a;font-size:22px;font-weight:bold">KOTAILOR</p>
<p style="margin:0 0 6px;color:#34495e">Plataforma de gestión para sastrerías<br>en República Dominicana</p>
<p style="margin:0"><a href="${website}" style="color:#00778d">tailor.kolectiv.com.do</a></p>
</div>
<p style="margin:0">Este es un mensaje automático. Por favor, no respondas directamente a esta dirección.</p>`);
}

export function customerEmailVerification(workshopName: string, verificationUrl: string): string {
  return layout(`<p style="color:#101f3a;font-size:22px;font-weight:bold">KOTAILOR</p>
<h1 style="color:#00778d;font-size:20px">Verifica tu nuevo correo</h1>
<p>La sastrería ${escapeHtml(workshopName)} solicitó actualizar el correo de tu ficha.</p>
<p>Para confirmar el cambio, abre el enlace e inicia sesión con la cuenta de Google correspondiente a este correo.</p>
<p><a href="${escapeHtml(verificationUrl)}" style="color:#00778d">Verificar correo</a></p>
<p>El enlace es de un solo uso y vence en 24 horas. Si no reconoces esta solicitud, contacta directamente a la sastrería.</p>
<p>Este es un mensaje automático. Por favor, no respondas directamente a esta dirección.</p>`);
}

export function customerEmailChangeNotice(workshopName: string): string {
  return layout(`<p style="color:#101f3a;font-size:22px;font-weight:bold">KOTAILOR</p>
<h1 style="color:#00778d;font-size:20px">Solicitud de cambio de correo</h1>
<p>La sastrería ${escapeHtml(workshopName)} solicitó cambiar el correo asociado a tu ficha.</p>
<p>El acceso al portal de esa sastrería permanecerá suspendido mientras se verifica el nuevo correo.</p>
<p>Si no reconoces esta solicitud, contacta directamente a la sastrería.</p>
<p>Este es un mensaje automático. Por favor, no respondas directamente a esta dirección.</p>`);
}

export type InvitationAudience = 'customer' | 'owner' | 'staff' | 'creator';

export function invitationEmail(audience: InvitationAudience, workshopName: string | null, invitationUrl: string, expiresAt: Date): string {
  const workshop = workshopName === null ? '' : escapeHtml(workshopName);
  const purpose: Record<InvitationAudience, string> = {
    customer: `La sastrería ${workshop} te invita a vincular tu cuenta de cliente con su portal.`,
    owner: `La sastrería ${workshop} te invita a incorporarte como administrador.`,
    staff: `La sastrería ${workshop} te invita a incorporarte como empleado, sin permisos administrativos.`,
    creator: 'El equipo de KOTAILOR te invita a crear tu sastrería.',
  };
  const expiry = new Intl.DateTimeFormat('es-DO', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Santo_Domingo',
  }).format(expiresAt);
  return layout(`<p style="color:#101f3a;font-size:22px;font-weight:bold">KOTAILOR</p>
<h1 style="color:#00778d;font-size:20px">Tienes una invitación</h1>
<p>${purpose[audience]}</p>
<p>Abre el enlace e inicia sesión con la cuenta de Google correspondiente a este correo.</p>
<p><a href="${escapeHtml(invitationUrl)}" style="color:#00778d">Revisar invitación</a></p>
<p>El enlace vence el ${escapeHtml(expiry)} (hora de Santo Domingo). Si no esperabas esta invitación, ignora el mensaje.</p>
<p>Este es un mensaje automático. Por favor, no respondas directamente a esta dirección.</p>`);
}
