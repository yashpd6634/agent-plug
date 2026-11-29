import {Command} from "commander";

const program = new Command();

program.name("sendkit").description("SendKit tutorial CLI").command("telegram").description("Send a Telegram message")