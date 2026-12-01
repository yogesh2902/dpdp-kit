// A parent's page: link a child's account, pass the check (Rule 10), and choose for them (Section 9(1)).
import { cookies } from "next/headers";
import { FamilyClient } from "./family";

export default async function FamilyPage() {
  const signedIn = (await cookies()).has("chai_user");
  return (
    <>
      <h1>Family</h1>
      {signedIn ? <FamilyClient /> : <p className="lede">Please <a href="/">create an account</a> first.</p>}
    </>
  );
}
