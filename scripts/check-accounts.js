require("dotenv").config();
const mongoose = require("mongoose");

(async () => {
  await mongoose.connect(process.env.DB_ADDRESS);
  const cols = await mongoose.connection.db.listCollections().toArray();
  console.log(
    "collections:",
    cols.map((c) => c.name).filter((n) => /account|admin|merchant/i.test(n))
  );
  for (const name of ["accounts", "account", "Accounts"]) {
    try {
      const n = await mongoose.connection.db.collection(name).countDocuments();
      console.log(name, "count", n);
    } catch (_) {}
  }
  const doc =
    (await mongoose.connection.db.collection("accounts").findOne({ email: "priya.admin@alqadar.com" })) ||
    (await mongoose.connection.db.collection("account").findOne({ email: "priya.admin@alqadar.com" }));
  if (!doc) {
    console.log("admin not found");
  } else {
    console.log({
      email: doc.email,
      status: doc.status,
      role: doc.role,
      portalExpiryDate: doc.portalExpiryDate,
      lastPaymentDate: doc.lastPaymentDate,
    });
  }
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
