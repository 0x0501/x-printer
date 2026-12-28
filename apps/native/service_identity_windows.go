package main

func newServiceSetup(simulated bool) (serviceSetup, error) {
	setup := serviceSetup{name: "XPrinter", title: appName, simulated: simulated}
	if simulated {
		setup.name, setup.title = "XPrinterSimulator", appName+" Simulator"
	} else if releaseOrigin == "" {
		setup.name, setup.title = "XPrinterDev", appName+" Dev"
	}
	return setup.withPaths()
}
