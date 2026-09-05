import dotenv from "dotenv"
import nodemailer from "nodemailer"
dotenv.config()

const isEmailConfigured = () => {
  const user = process.env.EMAIL_USER;
  const clientId = process.env.CLIENT_ID;
  const secret = process.env.CLIENT_SECRET;
  const token = process.env.REFRESH_TOKEN;

  return (
    user &&
    clientId &&
    secret &&
    token &&
    !user.includes("your_email") &&
    !clientId.includes("google_oauth")
  );
};

let transporter = null;

if (isEmailConfigured()) {
  transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      type: "OAuth2",
      user: process.env.EMAIL_USER,
      clientId: process.env.CLIENT_ID,
      clientSecret: process.env.CLIENT_SECRET,
      refreshToken: process.env.REFRESH_TOKEN,
    },
  });

  transporter.verify((error, success) => {
    if (error) {
      console.warn("⚠️ Gmail OAuth verification error:", error.message);
    } else {
      console.log("✅ Email server is ready to send transaction alerts");
    }
  });
} else {
  console.log("ℹ️ Email alerts disabled (optional Gmail OAuth not configured — running in offline email mode).");
}

// Function to send email
export const sendEmail = async (to, subject, text, html) => {
  if (!transporter) {
    console.log(`[Email Notification Simulated] To: ${to} | Subject: ${subject}`);
    return;
  }

  try {
    const info = await transporter.sendMail({
      from: `"Harsh_bank" <${process.env.EMAIL_USER}>`,
      to,
      subject,
      text,
      html,
    });

    console.log("Message sent: %s", info.messageId);
  } catch (error) {
    console.warn("Error sending email:", error.message);
  }
};

export async function testemail(userEMAIL,name){
     const subject = "Welcome to Harsh Bank";
     const text="thank you for registering"

    const html = `
        <h1>Welcome, ${name}!</h1>
        <p>Your account has been successfully created.</p>
        <p>Thank you for joining our Harsh Bank</p>
    `;
    sendEmail(userEMAIL,subject,text,html)
}
export async function transaction_mail(
    userEMAIL,
    name,
    amount,
    otherUserName,
    type
) {
    let subject;
    let text;
    let html;

    if (type === "DEBIT") {
        subject = "Transaction Debited";

        text = `₹${amount} has been debited from your account and sent to ${otherUserName}.`;

        html = `
            <h1>Hello, ${name}!</h1>
            <p>₹${amount} has been <strong>debited</strong> from your account.</p>
            <p>Sent to: <strong>${otherUserName}</strong></p>
            <p>Your transaction has been completed successfully.</p>
        `;
    }

    if (type === "CREDIT") {
        subject = "Transaction Credited";

        text = `₹${amount} has been credited to your account from ${otherUserName}.`;

        html = `
            <h1>Hello, ${name}!</h1>
            <p>₹${amount} has been <strong>credited</strong> to your account.</p>
            <p>Received from: <strong>${otherUserName}</strong></p>
            <p>Your transaction has been completed successfully.</p>
        `;
    }

    await sendEmail(userEMAIL, subject, text, html);
}



