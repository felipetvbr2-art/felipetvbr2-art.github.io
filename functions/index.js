const { onSchedule } = require("firebase-functions/v2/scheduler");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");

initializeApp();

const db = getFirestore();
const TIME_ZONE = "America/Sao_Paulo";

function dateInSaoPaulo(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function addOneDay(dateString) {
  const [year, month, day] = dateString.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + 1));
  return date.toISOString().slice(0, 10);
}

function monthOf(dateString) {
  return String(dateString || "").slice(0, 7);
}

exports.sendDueDateReminders = onSchedule(
  {
    schedule: "25 16 * * *",
    timeZone: TIME_ZONE,
    region: "southamerica-east1",
    memory: "256MiB",
    timeoutSeconds: 300,
    maxInstances: 1
  },
  async () => {
    const today = dateInSaoPaulo(new Date());
    const tomorrow = addOneDay(today);
    const profiles = await db.collectionGroup("perfil")
      .where("notificationsEnabled", "==", true)
      .get();

    for (const profile of profiles.docs) {
      const profileData = profile.data();
      const token = profileData.fcmToken;
      if (!token || profileData.notificationLastSentDate === today) continue;

      const accountDoc = profile.ref.parent.parent;
      if (!accountDoc || accountDoc.parent.id !== "usuarios") continue;

      try {
        const principalRef = db.doc(`usuarios/${accountDoc.id}/dados/principal`);
        const principalSnap = await principalRef.get();
        if (!principalSnap.exists) continue;

        const principal = principalSnap.data() || {};
        const clients = Array.isArray(principal.clients) ? principal.clients : [];
        const payments = Array.isArray(principal.payments) ? principal.payments : [];

        const dueTomorrow = clients.filter((client) => {
          if (!client || client.dueDate !== tomorrow || !client.id) return false;
          const paidThisMonth = payments
            .filter((payment) =>
              payment.clientId === client.id &&
              monthOf(payment.date) === monthOf(today)
            )
            .reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
          return paidThisMonth < Number(client.price || 0);
        });

        if (dueTomorrow.length === 0) continue;

        const names = dueTomorrow.slice(0, 3).map((client) => client.name || "Cliente");
        const extra = dueTomorrow.length > 3 ? ` e mais ${dueTomorrow.length - 3}` : "";
        const body = dueTomorrow.length === 1
          ? `${names[0]} vence amanhã. Confira a cobrança no aplicativo.`
          : `${dueTomorrow.length} clientes vencem amanhã: ${names.join(", ")}${extra}.`;

        await getMessaging().send({
          token,
          notification: {
            title: "Gestão de Clientes — vencimentos amanhã",
            body
          },
          data: {
            type: "due_date_reminder",
            dueDate: tomorrow,
            count: String(dueTomorrow.length)
          },
          webpush: {
            notification: {
              icon: "/icons/app-icon-192.png",
              badge: "/icons/app-icon-192.png",
              tag: `due-date-${today}`,
              renotify: false
            },
            fcmOptions: {
              link: "https://felipetvbr2-art.github.io/"
            }
          }
        });

        await profile.ref.set({
          notificationLastSentDate: today,
          notificationLastSentAt: FieldValue.serverTimestamp()
        }, { merge: true });
      } catch (error) {
        console.error("Falha ao enviar lembrete de vencimento", {
          profilePath: profile.ref.path,
          code: error.code || "unknown",
          message: error.message || String(error)
        });

        if (error.code === "messaging/registration-token-not-registered" ||
            error.code === "messaging/invalid-registration-token") {
          await profile.ref.set({
            notificationsEnabled: false,
            fcmToken: FieldValue.delete()
          }, { merge: true });
        }
      }
    }
  }
);
